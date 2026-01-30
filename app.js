```javascript name=app.js
/**
 * app.js
 *
 * Single-file deployable Node.js Express app for JAMB CBT backend with:
 * - Firestore (source of truth)
 * - Typesense search integration (local or cloud)
 * - Algolia optional search integration
 * - Endpoints:
 *    GET  /questions?topic_id=...&limit=...
 *    GET  /search/typesense?q=...&year_from=&year_to=&topic_id=&subject_id=
 *    GET  /search/algolia?q=... (requires ALGOLIA env vars)
 *    POST /attempts  -> scores & persists attempt
 *    POST /ai/answer -> RAG + OpenAI -> cached solution (stores under question.ai_solution)
 * - CLI helper commands (seed, sync:typesense, sync:algolia)
 *
 * Usage:
 *   # set environment variables (see below)
 *   node app.js                # start server (default port 4000)
 *   node app.js seed           # seed 30 years of mock questions into Firestore
 *   node app.js sync:typesense # bulk index Firestore -> Typesense
 *   node app.js sync:algolia   # bulk index Firestore -> Algolia
 *
 * Environment variables (recommended through .env or Cloud Run secrets):
 *   PORT=4000
 *   GCLOUD_PROJECT=test-project
 *   FIRESTORE_EMULATOR_HOST=localhost:8080   # when using emulator
 *
 *   TYPESENSE_HOST=localhost
 *   TYPESENSE_PORT=8108
 *   TYPESENSE_PROTOCOL=http
 *   TYPESENSE_API_KEY=xyz
 *   TYPESENSE_COLLECTION=questions
 *
 *   ALGOLIA_APP_ID=...         # optional
 *   ALGOLIA_ADMIN_KEY=...      # used by sync script (never put on client)
 *   ALGOLIA_SEARCH_KEY=...     # search-only key (safe for client)
 *   ALGOLIA_INDEX=questions_index
 *
 *   OPENAI_API_KEY=...         # required for AI endpoint (or set to another LLM provider)
 *   OPENAI_MODEL=gpt-4o-mini   # or gpt-4o, gpt-4o-mini etc.
 *   AI_MAX_CONTEXT=5
 *   AI_MAX_TOKENS=700
 *
 * Notes:
 * - Keep admin keys (Algolia admin, Typesense write keys, OpenAI key) secret.
 * - For local dev, run Firestore emulator and Docker Typesense:
 *    firebase emulators:start --only firestore
 *    docker-compose up -d (Typesense)
 *
 * Dependencies (install before running):
 *   npm install express firebase-admin typesense algoliasearch node-fetch dotenv
 *
 * Author: Senior Full-Stack assistant (combined single-file)
 */

require('dotenv').config();
const express = require('express');
const admin = require('firebase-admin');
const Typesense = require('typesense');
const algoliasearch = require('algoliasearch');
const fetch = require('node-fetch'); // safe for Node 16/18; replace with global fetch on Node18+ if desired
const process = require('process');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 4000;
const GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'test-project';

// Initialize Firebase Admin
if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.applicationDefault(),
    projectId: GCLOUD_PROJECT
  });
}
const db = admin.firestore();

// ---------- Typesense client ----------
const TYPESENSE_HOST = process.env.TYPESENSE_HOST || 'localhost';
const TYPESENSE_PORT = process.env.TYPESENSE_PORT || '8108';
const TYPESENSE_PROTOCOL = process.env.TYPESENSE_PROTOCOL || 'http';
const TYPESENSE_API_KEY = process.env.TYPESENSE_API_KEY || 'xyz';
const TYPESENSE_COLLECTION = process.env.TYPESENSE_COLLECTION || 'questions';

const typesenseClient = new Typesense.Client({
  nodes: [
    {
      host: TYPESENSE_HOST,
      port: Number(TYPESENSE_PORT),
      protocol: TYPESENSE_PROTOCOL
    }
  ],
  apiKey: TYPESENSE_API_KEY,
  connectionTimeoutSeconds: 5
});

// ---------- Algolia client (search-only for queries) ----------
let algoliaIndex = null;
if (process.env.ALGOLIA_APP_ID && process.env.ALGOLIA_SEARCH_KEY && process.env.ALGOLIA_INDEX) {
  const algoliaClient = algoliasearch(process.env.ALGOLIA_APP_ID, process.env.ALGOLIA_SEARCH_KEY);
  algoliaIndex = algoliaClient.initIndex(process.env.ALGOLIA_INDEX);
  console.log('Algolia search enabled');
}

// ---------- Algolia admin client (for bulk sync) ----------
let algoliaAdmin = null;
if (process.env.ALGOLIA_APP_ID && process.env.ALGOLIA_ADMIN_KEY && process.env.ALGOLIA_INDEX) {
  algoliaAdmin = algoliasearch(process.env.ALGOLIA_APP_ID, process.env.ALGOLIA_ADMIN_KEY).initIndex(process.env.ALGOLIA_INDEX);
}

// ---------- AI / OpenAI config ----------
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const MAX_CONTEXT = Number(process.env.AI_MAX_CONTEXT || 5);
const MAX_TOKENS = Number(process.env.AI_MAX_TOKENS || 700);

// ---------- Helper: computeScore ----------
function computeScore(questions, selectedOptionIndices) {
  const perQuestionResults = questions.map((q, idx) => {
    const selectedIndex = selectedOptionIndices[idx] ?? null;
    const correctIndex = typeof q.correct_option_index === 'number' ? q.correct_option_index : null;
    const correct = correctIndex !== null && selectedIndex === correctIndex;
    return {
      questionId: q.id,
      correct,
      correctIndex,
      selectedIndex
    };
  });

  const correctCount = perQuestionResults.filter(r => r.correct).length;
  const total = questions.length;
  const percent = total === 0 ? 0 : Math.round((correctCount / total) * 100);
  return { correctCount, total, percent, perQuestionResults };
}

// ---------- Endpoint: GET /questions?topic_id=...&limit=50 ----------
app.get('/questions', async (req, res) => {
  try {
    const { topic_id, subject_id, limit = 50 } = req.query;
    if (!topic_id) return res.status(400).json({ error: 'topic_id is required' });

    let q = db.collection('questions').where('topic_id', '==', topic_id).limit(Number(limit));
    if (subject_id) q = q.where('subject_id', '==', subject_id);

    const snap = await q.get();
    const results = [];
    snap.forEach(doc => results.push({ id: doc.id, ...doc.data() }));
    return res.json({ count: results.length, results });
  } catch (err) {
    console.error('GET /questions error', err);
    return res.status(500).json({ error: err.message });
  }
});

// ---------- Endpoint: GET /search/typesense ----------
app.get('/search/typesense', async (req, res) => {
  try {
    const {
      q = '',
      subject_id,
      topic_id,
      year_from,
      year_to,
      difficulty,
      page = 1,
      per_page = 20
    } = req.query;

    const searchParameters = {
      q: q || '*',
      query_by: 'text,source',
      page: Number(page),
      per_page: Number(per_page)
    };
    const filters = [];
    if (subject_id) filters.push(`subject_id:=${subject_id}`);
    if (topic_id) filters.push(`topic_id:=${topic_id}`);
    if (difficulty) filters.push(`difficulty:=${difficulty}`);
    if (year_from) filters.push(`year:>=${Number(year_from)}`);
    if (year_to) filters.push(`year:<=${Number(year_to)}`);
    if (filters.length) searchParameters.filter_by = filters.join(' && ');

    const r = await typesenseClient.collections(TYPESENSE_COLLECTION).documents().search(searchParameters);
    return res.json({
      found: r.found,
      hits: r.hits.map(h => h.document),
      page: r.page,
      per_page: r.request_params.per_page
    });
  } catch (err) {
    console.error('Typesense search error', err);
    return res.status(500).json({ error: err.message });
  }
});

// ---------- Endpoint: GET /search/algolia ----------
app.get('/search/algolia', async (req, res) => {
  if (!algoliaIndex) return res.status(400).json({ error: 'Algolia not configured' });

  try {
    const {
      q = '',
      subject_id,
      topic_id,
      year_from,
      year_to,
      difficulty,
      page = 0,
      hitsPerPage = 20
    } = req.query;

    const numericFilters = [];
    if (year_from) numericFilters.push(`year>=${Number(year_from)}`);
    if (year_to) numericFilters.push(`year<=${Number(year_to)}`);

    const filters = [];
    if (subject_id) filters.push(`subject_id:${subject_id}`);
    if (topic_id) filters.push(`topic_id:${topic_id}`);
    if (difficulty) filters.push(`difficulty:${difficulty}`);

    const params = {
      page: Number(page),
      hitsPerPage: Number(hitsPerPage),
      numericFilters: numericFilters.length ? numericFilters : undefined,
      filters: filters.length ? filters.join(' AND ') : undefined
    };

    const result = await algoliaIndex.search(q, params);
    return res.json({
      total: result.nbHits,
      page: result.page,
      hitsPerPage: result.hitsPerPage,
      hits: result.hits
    });
  } catch (err) {
    console.error('Algolia search error', err);
    return res.status(500).json({ error: err.message });
  }
});

// ---------- Endpoint: POST /attempts ----------
app.post('/attempts', async (req, res) => {
  try {
    const { userId, topicId, questionIds, selectedOptionIndices } = req.body;
    if (!userId || !topicId || !Array.isArray(questionIds) || !Array.isArray(selectedOptionIndices)) {
      return res.status(400).json({ error: 'invalid_payload' });
    }

    // fetch question docs
    const docs = await Promise.all(questionIds.map(id => db.collection('questions').doc(id).get()));
    const questions = docs.map(d => ({ id: d.id, ...d.data() }));

    const score = computeScore(questions, selectedOptionIndices);

    const attemptDoc = {
      userId,
      topicId,
      questionIds,
      selectedOptionIndices,
      score,
      created_at: admin.firestore.FieldValue.serverTimestamp()
    };

    const attemptRef = await db.collection('attempts').add(attemptDoc);
    return res.json({ attemptId: attemptRef.id, score });
  } catch (err) {
    console.error('POST /attempts error', err);
    return res.status(500).json({ error: err.message });
  }
});

// ---------- AI endpoint: POST /ai/answer ----------
/**
 * Body: { questionId: string, mode?: 'step_by_step'|'concise'|'explain_only', force?: boolean }
 */
app.post('/ai/answer', async (req, res) => {
  try {
    const { questionId, mode = 'step_by_step', force = false } = req.body;
    if (!questionId) return res.status(400).json({ error: 'questionId is required' });

    const qRef = db.collection('questions').doc(questionId);
    const qSnap = await qRef.get();
    if (!qSnap.exists) return res.status(404).json({ error: 'question not found' });
    const q = { id: qSnap.id, ...qSnap.data() };

    if (!force && q.ai_solution && q.ai_solution.answer_text) {
      return res.json({ cached: true, solution: q.ai_solution });
    }

    // Get RAG context from Typesense
    let ragDocs = [];
    try {
      const r = await typesenseClient.collections(TYPESENSE_COLLECTION).documents().search({
        q: (q.text || '').slice(0, 512) || '*',
        query_by: 'text,source',
        per_page: MAX_CONTEXT,
        page: 1
      });
      ragDocs = (r.hits || []).map(h => h.document);
    } catch (err) {
      console.warn('Typesense RAG search failed:', err.message || err);
      ragDocs = [];
    }

    // Build prompt messages
    const messages = buildPromptMessagesForOpenAI(q, ragDocs, mode);

    // Call OpenAI (Chat Completions API)
    if (!OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY not configured' });

    const llmResp = await callOpenAI(messages, MAX_TOKENS);

    // Save AI solution into Firestore (cache)
    const aiSolution = {
      answer_text: llmResp.text,
      model: llmResp.model,
      created_at: admin.firestore.FieldValue.serverTimestamp(),
      rag_sources: ragDocs.map(d => d.id).filter(Boolean),
      provider: 'openai'
      // NOTE: avoid storing raw huge outputs; store prompt ids or short metadata if required
    };

    await qRef.update({ ai_solution: aiSolution });

    return res.json({ cached: false, solution: aiSolution });
  } catch (err) {
    console.error('/ai/answer error', err);
    return res.status(500).json({ error: err.message });
  }
});

// ---------- Helper: build prompt messages ----------
function buildPromptMessagesForOpenAI(questionDoc, ragDocs = [], mode = 'step_by_step') {
  const instructionVariants = {
    step_by_step:
      "You are an expert high-school/college Physics teacher. Provide a clear, step-by-step solution showing reasoning, intermediate calculations, and final numeric/option answer. Use simple language, label steps clearly, and include the final answer. If uncertain, explicitly say so and provide how to verify.",
    concise:
      "You are an expert Physics tutor. Provide a concise correct solution and the final answer with essential calculations only.",
    explain_only:
      "Provide only the explanation and reasoning for the solution; include the final answer at the end."
  };

  const systemMessage = {
    role: 'system',
    content:
      "You are an AI assistant that solves physics/maths exam-style multiple-choice and numeric questions. Use the provided context (related past questions) to reduce hallucination. Cite related question ids used from context. If assumptions are required, list them explicitly."
  };

  const userParts = [];
  userParts.push(`QUESTION (id: ${questionDoc.id}):\n${questionDoc.text || ''}`);
  if (Array.isArray(questionDoc.options) && questionDoc.options.length) {
    userParts.push(
      `OPTIONS:\n${questionDoc.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join('\n')}`
    );
  }
  if (questionDoc.year) userParts.push(`SOURCE: ${questionDoc.source || ''} (${questionDoc.year})`);
  userParts.push(`REQUEST: Solve the question. Mode: ${mode}.`);

  if (ragDocs && ragDocs.length) {
    userParts.push('\nRELATED PAST QUESTIONS (context, cite ids if used):');
    ragDocs.forEach((d, i) => {
      userParts.push(`${i + 1}) [id:${d.id}] ${d.text}${d.options ? ' OPTIONS: ' + d.options.map((o, idx) => `${String.fromCharCode(65 + idx)}:${o}`).join('; ') : ''}`);
    });
  }

  const userMessage = { role: 'user', content: userParts.join('\n\n') };
  const assistantMessage = { role: 'assistant', content: instructionVariants[mode] || instructionVariants.step_by_step };
  return [systemMessage, assistantMessage, userMessage];
}

// ---------- Helper: call OpenAI Chat Completions ----------
async function callOpenAI(messages, maxTokens = 700) {
  // Using OpenAI Chat Completions endpoint
  const url = 'https://api.openai.com/v1/chat/completions';
  const payload = {
    model: OPENAI_MODEL,
    messages,
    max_tokens: maxTokens,
    temperature: 0.0
  };

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`OpenAI API error: ${resp.status} ${body}`);
  }

  const data = await resp.json();
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  return { text, model: data.model || OPENAI_MODEL, raw: data };
}

// ---------- Bulk: ensure Typesense collection exists ----------
async function ensureTypesenseCollection() {
  const schema = {
    name: TYPESENSE_COLLECTION,
    fields: [
      { name: 'id', type: 'string' },
      { name: 'text', type: 'string' },
      { name: 'subject_id', type: 'string', facet: true },
      { name: 'topic_id', type: 'string', facet: true },
      { name: 'year', type: 'int32', facet: true },
      { name: 'difficulty', type: 'string', facet: true },
      { name: 'source', type: 'string' }
    ],
    default_sorting_field: 'year'
  };

  try {
    await typesenseClient.collections(TYPESENSE_COLLECTION).retrieve();
    // exists
  } catch (err) {
    if (err && err.httpStatus === 404) {
      await typesenseClient.collections().create(schema);
    } else {
      throw err;
    }
  }
}

// ---------- Bulk: fetch all questions from Firestore ----------
async function fetchAllQuestionsFromFirestore() {
  const snap = await db.collection('questions').get();
  const docs = [];
  snap.forEach(doc => {
    const q = doc.data();
    docs.push({
      id: doc.id,
      text: q.text || '',
      subject_id: q.subject_id || '',
      topic_id: q.topic_id || '',
      year: q.year || null,
      difficulty: q.difficulty || '',
      source: q.source || ''
    });
  });
  return docs;
}

// ---------- Bulk: sync to Typesense ----------
async function bulkSyncToTypesense() {
  console.log('Starting bulk sync to Typesense...');
  await ensureTypesenseCollection();
  const docs = await fetchAllQuestionsFromFirestore();
  console.log(`Indexing ${docs.length} documents to Typesense collection ${TYPESENSE_COLLECTION}`);
  const chunkSize = 500;
  for (let i = 0; i < docs.length; i += chunkSize) {
    const chunk = docs.slice(i, i + chunkSize);
    await typesenseClient.collections(TYPESENSE_COLLECTION).documents().import(chunk, { action: 'upsert' });
    console.log(`Imported chunk ${i / chunkSize + 1}`);
  }
  console.log('Typesense bulk sync completed.');
}

// ---------- Bulk: sync to Algolia ----------
async function bulkSyncToAlgolia() {
  if (!algoliaAdmin) throw new Error('Algolia admin client not configured (set ALGOLIA_APP_ID and ALGOLIA_ADMIN_KEY)');
  console.log('Starting bulk sync to Algolia...');
  const records = await fetchAllQuestionsFromFirestore();
  console.log(`Indexing ${records.length} records to Algolia index ${process.env.ALGOLIA_INDEX}`);
  const chunkSize = 1000;
  for (let i = 0; i < records.length; i += chunkSize) {
    const chunk = records.slice(i, i + chunkSize).map(r => ({
      objectID: r.id,
      text: r.text,
      subject_id: r.subject_id,
      topic_id: r.topic_id,
      year: r.year,
      difficulty: r.difficulty,
      source: r.source
    }));
    await algoliaAdmin.saveObjects(chunk);
    console.log(`Indexed chunk ${i / chunkSize + 1}`);
  }
  console.log('Algolia bulk sync completed.');
}

// ---------- CLI: seed 30 years of mock data ----------
async function seedThirtyYearsMock({ questionsPerYear = 10, subjectId = 'physics', topicId = 'linear_momentum' } = {}) {
  console.log('Seeding 30 years of mock questions into Firestore...');
  const now = new Date();
  const currentYear = now.getFullYear();
  const startYear = currentYear - 29;
  let count = 0;

  await db.collection('subjects').doc(subjectId).set({ name: 'Physics', slug: 'physics' }, { merge: true });
  await db.collection('topics').doc(topicId).set({ name: 'Linear Momentum', subject_id: subjectId, slug: 'linear-momentum' }, { merge: true });

  for (let year = startYear; year <= currentYear; year++) {
    for (let i = 0; i < questionsPerYear; i++) {
      const id = `phys-${year}-${String(i + 1).padStart(3, '0')}`;
      const doc = {
        subject_id: subjectId,
        topic_id: topicId,
        text: `Mock ${count + 1} (${year}) - Momentum concept example question #${i + 1}.`,
        options: ['A', 'B', 'C', 'D'],
        correct_option_index: Math.floor(Math.random() * 4),
        explanation: 'Mock explanation.',
        year,
        exam_type: 'JAMB',
        source: `JAMB ${year}`,
        difficulty: ['easy', 'medium', 'hard'][Math.floor(Math.random() * 3)],
        created_at: admin.firestore.Timestamp.now()
      };
      await db.collection('questions').doc(id).set(doc);
      count++;
    }
  }
  console.log(`Seeded ${count} mock questions from ${startYear} to ${currentYear}`);
}

// ---------- Start server ----------
async function startServer() {
  app.listen(PORT, () => {
    console.log(`Server started on port ${PORT}`);
    console.log(`Typesense: ${TYPESENSE_HOST}:${TYPESENSE_PORT} collection=${TYPESENSE_COLLECTION}`);
    console.log(`Algolia configured: ${!!algoliaIndex}`);
    console.log(`OpenAI configured: ${!!OPENAI_API_KEY}`);
  });
}

// ---------- CLI dispatch ----------
async function cli() {
  const arg = process.argv[2];
  try {
    if (arg === 'seed') {
      await seedThirtyYearsMock();
      process.exit(0);
    } else if (arg === 'sync:typesense') {
      await bulkSyncToTypesense();
      process.exit(0);
    } else if (arg === 'sync:algolia') {
      await bulkSyncToAlgolia();
      process.exit(0);
    
