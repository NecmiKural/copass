/**
 * memory.js — zero-dependency SQLite FTS5 cross-agent memory index.
 *
 * Sessions found by the adapters are redacted, assembled and split into
 * channel-tagged searchable chunks. Queries are folded to ASCII and run
 * through tiered FTS5 matching, then balanced across channels so noisy tool
 * output cannot drown out prose decisions.
 */

import { chmodSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { adapterByName } from '../agents/index.js';
import { assemble } from './assemble.js';
import { canon } from './project.js';
import { redact, redactEvents } from './redact.js';
import { defaultContext, findCandidates } from './relay.js';
import { openReadOnly, openReadWrite } from './sqlite.js';
import { clip, extractConstraints, isCorrection } from './text.js';
import {
  balanceByChannel,
  buildExchangeFrame,
  excerptAround,
  extractTurnRows,
  fitTurnsRange,
  foldSearchText,
  formatRecallHits,
  formatScanResult,
  formatSketchResult,
  formatTurnsRange,
  normalizeChannel,
  parseDayBound,
  parseSearchQuery,
} from './turns.js';

const FTS_FETCH_LIMIT = 5000;
const SCAN_CAP = 200;
const WORD_RE = /[\p{L}\p{N}_]+/gu;

const pick = (value, fallback) => value ?? fallback;
const orPick = (value, fallback) => value || fallback;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  agent TEXT,
  session_id TEXT,
  cwd TEXT,
  project_root TEXT,
  title TEXT,
  preview TEXT,
  model TEXT,
  started_at INTEGER,
  last_activity INTEGER,
  turn_count INTEGER,
  indexed_at INTEGER,
  PRIMARY KEY (agent, session_id)
);
CREATE TABLE IF NOT EXISTS turns (
  agent TEXT,
  session_id TEXT,
  seq INTEGER,
  ts INTEGER,
  prompt TEXT,
  replies_json TEXT,
  tools_json TEXT,
  interrupted INTEGER,
  PRIMARY KEY (agent, session_id, seq)
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT,
  session_id TEXT,
  seq INTEGER,
  channel TEXT,
  ts INTEGER,
  text TEXT
);
CREATE INDEX IF NOT EXISTS idx_chunks_session ON chunks(agent, session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_root, last_activity DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(search_text, tokenize='unicode61 remove_diacritics 2');
PRAGMA user_version = 1;
`;

/** Path of the shared memory database for this context. */
export function memoryDbPath(ctx) {
  const base = ctx.env.COPASS_HOME || join(ctx.home, '.copass');
  return join(base, 'memory.sqlite');
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function assertNotSymlink(path, label) {
  const st = lstatOrNull(path);
  if (!st) return null;
  if (st.isSymbolicLink()) throw new Error(`Refusing to use ${label} because it is a symlink: ${path}`);
  return st;
}

function tryChmod(path, mode) {
  try {
    chmodSync(path, mode);
  } catch {
    // best effort on filesystems without POSIX permissions
  }
}

function ensureDbDir(dbPath, create) {
  const dir = dirname(dbPath);
  const existing = assertNotSymlink(dir, 'memory directory');
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`Memory path is not a directory: ${dir}`);
    return;
  }
  if (!create) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tryChmod(dir, 0o700);
}

function prepareDbPath(ctx, { create }) {
  const dbPath = memoryDbPath(ctx);
  ensureDbDir(dbPath, create);
  const fileStat = assertNotSymlink(dbPath, 'memory database');
  if (fileStat && !fileStat.isFile()) throw new Error(`Memory path is not a file: ${dbPath}`);
  return { dbPath, exists: Boolean(fileStat) };
}

function ensureSchema(db) {
  db.exec(SCHEMA_SQL);
}

function projectKey(project) {
  const root = project.top || project.dir;
  return canon(root);
}

function loadExisting(db) {
  const map = new Map();
  const rows = db.prepare('SELECT agent, session_id, last_activity FROM sessions').all();
  for (const row of rows) map.set(`${row.agent}\0${row.session_id}`, row.last_activity);
  return map;
}

function redactText(value) {
  if (value === undefined || value === null) return null;
  const s = String(value);
  if (!s) return null;
  return redact(s).text;
}

function buildSessionMeta(loaded, candidate) {
  const meta = pick(loaded.meta, {});
  return {
    ...meta,
    agent: candidate.agent,
    sessionId: String(pick(meta.sessionId, candidate.id)),
    lastActivity: pick(meta.lastActivity, candidate.lastActivity),
    cwd: pick(meta.cwd, candidate.cwd),
    title: pick(meta.title, candidate.title),
    preview: pick(meta.preview, candidate.preview),
  };
}

function sessionRowFor(candidate, meta, turnCount, project, now) {
  return {
    agent: candidate.agent,
    sessionId: meta.sessionId,
    cwd: pick(meta.cwd, null),
    projectRoot: projectKey(project),
    title: redactText(meta.title),
    preview: redactText(meta.preview),
    model: pick(meta.model, null),
    startedAt: pick(meta.startedAt, null),
    lastActivity: pick(meta.lastActivity, candidate.lastActivity),
    turnCount,
    indexedAt: now,
  };
}

function prepareIndexed(candidate, loaded, project, now) {
  const redacted = redactEvents(loaded.events ?? []);
  const meta = buildSessionMeta(loaded, candidate);
  const assembled = assemble(meta, redacted.events);
  if (assembled.prompts.length === 0) return null;
  const extracted = extractTurnRows(assembled);
  return {
    sessionRow: sessionRowFor(candidate, meta, extracted.turns.length, project, now),
    turns: extracted.turns,
    chunks: extracted.chunks,
  };
}

function deleteSessionRows(db, agent, sessionId) {
  db.prepare(
    'DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE agent = ? AND session_id = ?)',
  ).run(agent, sessionId);
  db.prepare('DELETE FROM chunks WHERE agent = ? AND session_id = ?').run(agent, sessionId);
  db.prepare('DELETE FROM turns WHERE agent = ? AND session_id = ?').run(agent, sessionId);
  db.prepare('DELETE FROM sessions WHERE agent = ? AND session_id = ?').run(agent, sessionId);
}

function insertSessionRow(db, row) {
  db.prepare(
    `INSERT INTO sessions
      (agent, session_id, cwd, project_root, title, preview, model, started_at, last_activity, turn_count, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.agent,
    row.sessionId,
    row.cwd,
    row.projectRoot,
    row.title,
    row.preview,
    row.model,
    row.startedAt,
    row.lastActivity,
    row.turnCount,
    row.indexedAt,
  );
}

function insertTurnRows(db, row, turns) {
  const insert = db.prepare(
    `INSERT INTO turns (agent, session_id, seq, ts, prompt, replies_json, tools_json, interrupted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const turn of turns) {
    insert.run(
      row.agent,
      row.sessionId,
      turn.seq,
      turn.ts,
      turn.prompt,
      JSON.stringify(turn.replies),
      JSON.stringify(turn.tools),
      turn.interrupted ? 1 : 0,
    );
  }
}

function insertChunks(db, row, chunks) {
  const insertChunk = db.prepare(
    'INSERT INTO chunks (agent, session_id, seq, channel, ts, text) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertFts = db.prepare('INSERT INTO chunks_fts(rowid, search_text) VALUES (?, ?)');
  for (const chunk of chunks) {
    const result = insertChunk.run(row.agent, row.sessionId, chunk.seq, chunk.channel, chunk.ts, chunk.text);
    insertFts.run(Number(result.lastInsertRowid), chunk.searchText);
  }
}

function rollbackQuietly(db) {
  try {
    db.exec('ROLLBACK');
  } catch {
    // no active transaction
  }
}

function persistSession(db, row, turns, chunks) {
  db.exec('BEGIN');
  try {
    deleteSessionRows(db, row.agent, row.sessionId);
    insertSessionRow(db, row);
    insertTurnRows(db, row, turns);
    insertChunks(db, row, chunks);
    db.exec('COMMIT');
  } catch (err) {
    rollbackQuietly(db);
    throw err;
  }
}

function persistPrepared(db, data) {
  if (!data) return 'skipped';
  persistSession(db, data.sessionRow, data.turns, data.chunks);
  return 'indexed';
}

async function syncCandidate(db, candidate, project, ctx, now) {
  const adapter = adapterByName(candidate.agent);
  if (!adapter) return 'failed';
  try {
    const loaded = await adapter.loadSession(candidate, ctx);
    return persistPrepared(db, prepareIndexed(candidate, loaded, project, now));
  } catch {
    return 'failed';
  }
}

async function syncCandidates(db, candidates, existing, project, ctx, counts) {
  const now = Date.now();
  for (const candidate of candidates) {
    const key = `${candidate.agent}\0${candidate.id}`;
    const prev = existing.get(key);
    if (prev !== undefined && candidate.lastActivity <= prev) {
      counts.skipped += 1;
      continue;
    }
    const outcome = await syncCandidate(db, candidate, project, ctx, now);
    counts[outcome] += 1;
  }
}

/** Index every changed or new session of the project into memory.sqlite. */
export async function syncProject(project, options = {}, ctx = defaultContext()) {
  const { dbPath } = prepareDbPath(ctx, { create: true });
  const db = await openReadWrite(dbPath);
  if (!db) throw new Error(`Could not open memory database: ${dbPath}`);
  const counts = { indexed: 0, skipped: 0, failed: 0, total: 0, dbPath };
  try {
    ensureSchema(db);
    const existing = loadExisting(db);
    const candidates = await findCandidates(
      project,
      { from: options.from, exclude: options.exclude, includeSelf: true },
      ctx,
    );
    counts.total = candidates.length;
    await syncCandidates(db, candidates, existing, project, ctx, counts);
    return counts;
  } finally {
    db.close();
  }
}

function parseBoundOption(value, endOfDay) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return value;
  return parseDayBound(String(value), endOfDay);
}

function objectExclude(excludeSession) {
  const id = pick(pick(excludeSession.sessionId, excludeSession.session_id), excludeSession.id);
  if (!id) return null;
  return { id: String(id), agent: excludeSession.agent || null };
}

function excludeFilter(excludeSession) {
  if (!excludeSession) return null;
  if (typeof excludeSession === 'string') return { id: excludeSession, agent: null };
  return objectExclude(excludeSession);
}

function pushExclude(where, params, exclude) {
  if (!exclude) return;
  if (exclude.agent) {
    where.push('NOT (c.agent = ? AND c.session_id = ?)');
    params.push(exclude.agent, exclude.id);
    return;
  }
  where.push('c.session_id != ?');
  params.push(exclude.id);
}

function buildFilter(filters) {
  const where = [];
  const params = [];
  if (filters.projectKey) {
    where.push('s.project_root = ?');
    params.push(filters.projectKey);
  }
  if (filters.agent) {
    where.push('c.agent = ?');
    params.push(filters.agent);
  }
  if (filters.channel) {
    where.push('c.channel = ?');
    params.push(filters.channel);
  }
  if (filters.since !== null) {
    where.push('c.ts >= ?');
    params.push(filters.since);
  }
  if (filters.until !== null) {
    where.push('c.ts <= ?');
    params.push(filters.until);
  }
  pushExclude(where, params, filters.exclude);
  return { where, params };
}

function recallFilters(project, options, channel) {
  return {
    projectKey: options.all ? null : projectKey(project),
    agent: options.agent ?? null,
    channel,
    since: parseBoundOption(options.since, false),
    until: parseBoundOption(options.until, true),
    exclude: excludeFilter(options.excludeSession),
  };
}

function runFtsQuery(db, match, filter, limit) {
  const where = ['chunks_fts MATCH ?', ...filter.where];
  const sql = `SELECT c.id, c.agent, c.session_id, c.seq, c.channel, c.ts, c.text,
      s.project_root, s.cwd, s.title, s.model, s.last_activity, bm25(chunks_fts) AS bm25
    FROM chunks_fts
    JOIN chunks c ON c.id = chunks_fts.rowid
    JOIN sessions s ON s.agent = c.agent AND s.session_id = c.session_id
    WHERE ${where.join(' AND ')}
    ORDER BY bm25(chunks_fts)
    LIMIT ?`;
  return db.prepare(sql).all(match, ...filter.params, limit);
}

function mergeRows(seen, target, rows) {
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    target.push(row);
  }
}

function searchTiers(db, parsed, filter, minRows = 16) {
  const seen = new Set();
  const merged = [];
  if (parsed.strict) mergeRows(seen, merged, runFtsQuery(db, parsed.strict, filter, FTS_FETCH_LIMIT));
  if (parsed.broad) mergeRows(seen, merged, runFtsQuery(db, parsed.broad, filter, FTS_FETCH_LIMIT));
  if (parsed.prefix && merged.length < minRows) {
    mergeRows(seen, merged, runFtsQuery(db, parsed.prefix, filter, FTS_FETCH_LIMIT));
  }
  return merged;
}

function bm25Score(raw) {
  const relevance = Math.max(0, -Number(raw || 0));
  return (relevance + 0.1) / (1.1 + relevance);
}

function tokenCoverage(folded, tokens) {
  if (tokens.length === 0) return 0;
  let found = 0;
  for (const token of tokens) {
    if (folded.includes(token)) found += 1;
  }
  return found / tokens.length;
}

function phraseBoost(folded, phrases) {
  let found = 0;
  for (const phrase of phrases) {
    if (folded.includes(phrase)) found += 1;
  }
  return found > 0 ? Math.min(1, found / phrases.length) : 0;
}

function exactBoost(folded, parsed) {
  if (parsed.phrases.length > 0) return phraseBoost(folded, parsed.phrases);
  if (parsed.tokens.length > 1 && folded.includes(parsed.tokens.join(' '))) return 1;
  return 0;
}

function scoreRow(row, parsed) {
  const folded = foldSearchText(row.text);
  const base = bm25Score(row.bm25);
  const coverage = tokenCoverage(folded, parsed.tokens);
  const phrase = exactBoost(folded, parsed);
  const recency = Number(row.last_activity || 0) * 1e-15;
  const score = base * (1 + 0.6 * coverage) + 0.35 * phrase + recency;
  return { ...row, score };
}

function dedupScored(rows) {
  const best = new Map();
  for (const row of rows) {
    const key = `${row.agent}\0${row.session_id}\0${row.seq}`;
    const prev = best.get(key);
    if (!prev || row.score > prev.score) best.set(key, row);
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

function lastName(path) {
  return String(orPick(path, '')).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
}

function originOfRow(row) {
  const path = orPick(row.project_root, row.cwd);
  return orPick(lastName(path), '?');
}

function rowToHit(row) {
  return {
    id: Number(row.id),
    agent: row.agent,
    sessionId: row.session_id,
    seq: row.seq,
    channel: row.channel,
    ts: row.ts,
    text: row.text,
    score: row.score,
    projectRoot: row.project_root,
    cwd: row.cwd,
    title: row.title,
    model: row.model,
    lastActivity: row.last_activity,
    origin: originOfRow(row),
  };
}

function parseJsonArray(text) {
  try {
    const value = JSON.parse(pick(text, '[]'));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function rowToTurn(row) {
  if (!row) return null;
  return {
    seq: row.seq,
    ts: row.ts,
    prompt: row.prompt,
    replies: parseJsonArray(row.replies_json),
    tools: parseJsonArray(row.tools_json),
    interrupted: Boolean(row.interrupted),
  };
}

function loadTurn(db, agent, sessionId, seq) {
  const row = db
    .prepare(
      'SELECT seq, ts, prompt, replies_json, tools_json, interrupted FROM turns WHERE agent = ? AND session_id = ? AND seq = ?',
    )
    .get(agent, sessionId, seq);
  return rowToTurn(row);
}

function attachExchange(db, hit) {
  const turn = loadTurn(db, hit.agent, hit.sessionId, hit.seq);
  const next = loadTurn(db, hit.agent, hit.sessionId, hit.seq + 1);
  hit.exchange = buildExchangeFrame(hit, turn, next);
  return hit;
}

function turnKey(row) {
  return `${row.agent}\0${row.session_id}\0${row.seq}`;
}

function channelKey(channel) {
  return channel === 'prompt' || channel === 'reply' || channel === 'tool' ? channel : 'other';
}

function groupByChannel(ordered) {
  const buckets = new Map();
  for (const row of ordered) {
    const ch = channelKey(row.channel);
    if (!buckets.has(ch)) buckets.set(ch, []);
    buckets.get(ch).push(row);
  }
  return buckets;
}

function shiftUnused(list, used) {
  while (list.length > 0 && used.has(turnKey(list[0]))) list.shift();
  return list.length > 0 ? list.shift() : null;
}

function pickBalancedDistinct(ordered, k) {
  const buckets = groupByChannel(ordered);
  const channels = ['prompt', 'reply', 'tool', 'other'].filter((ch) => buckets.has(ch));
  const used = new Set();
  const out = [];
  let added = true;
  while (out.length < k && added) {
    added = false;
    for (const ch of channels) {
      if (out.length >= k) break;
      const next = shiftUnused(buckets.get(ch), used);
      if (!next) continue;
      used.add(turnKey(next));
      out.push(next);
      added = true;
    }
  }
  return out;
}

function runRecall(db, parsed, project, options, synced) {
  const channel = normalizeChannel(options.channel);
  const filter = buildFilter(recallFilters(project, options, channel));
  const k = options.k ?? 8;
  const rows = searchTiers(db, parsed, filter, Math.max(8, k));
  const ordered = rows.map((row) => scoreRow(row, parsed)).sort((a, b) => b.score - a.score);
  const picked = (channel ? dedupScored(ordered).slice(0, k) : pickBalancedDistinct(ordered, k))
    .sort((a, b) => b.score - a.score);
  let hits = picked.map(rowToHit);
  if (!options.oneline) hits = hits.map((hit) => attachExchange(db, hit));
  const text = formatRecallHits(hits, { oneline: Boolean(options.oneline) });
  return { hits, text, synced };
}

function hasQueryTerms(parsed) {
  if (parsed.strict) return true;
  if (parsed.broad) return true;
  return Boolean(parsed.prefix);
}

function emptyRecall(synced) {
  return { hits: [], text: formatRecallHits([]), synced };
}

/** Search indexed memory, balancing channels unless one is explicitly requested. */
export async function recall(query, project, options = {}, ctx = defaultContext()) {
  const parsed = parseSearchQuery(query);
  if (!hasQueryTerms(parsed)) return emptyRecall(null);
  const synced = options.sync === false ? null : await syncProject(project, {}, ctx);
  const { dbPath, exists } = prepareDbPath(ctx, { create: false });
  if (!exists) return emptyRecall(synced);
  const db = await openReadOnly(dbPath);
  if (!db) return emptyRecall(synced);
  try {
    return runRecall(db, parsed, project, options, synced);
  } finally {
    db.close();
  }
}

function parseSessionRef(ref) {
  const s = String(ref ?? '');
  const at = s.indexOf(':');
  if (at > 0) return { agent: s.slice(0, at), id: s.slice(at + 1) };
  return { agent: null, id: s };
}

function querySessionRows(db, parsed, project, options) {
  const where = [];
  const params = [];
  if (parsed.agent) {
    where.push('agent = ?');
    params.push(parsed.agent);
  }
  if (!options.all) {
    where.push('project_root = ?');
    params.push(projectKey(project));
  }
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM sessions${clause}`).all(...params);
}

function uniqueRow(rows, id) {
  if (rows.length === 1) return rows[0];
  if (rows.length > 1) throw new Error(`Ambiguous session "${id}" matches ${rows.length} sessions. Use agent:id.`);
  return null;
}

function matchSessionRows(rows, id) {
  const exact = rows.filter((row) => row.session_id === id);
  const matched = uniqueRow(exact, id);
  if (matched) return matched;
  const prefixed = rows.filter((row) => row.session_id.startsWith(id));
  return uniqueRow(prefixed, id);
}

function loadAllTurns(db, agent, sessionId) {
  const rows = db
    .prepare(
      'SELECT seq, ts, prompt, replies_json, tools_json, interrupted FROM turns WHERE agent = ? AND session_id = ? ORDER BY seq ASC',
    )
    .all(agent, sessionId);
  return rows.map(rowToTurn);
}

function querySession(db, sessionRef, project, options) {
  const parsed = parseSessionRef(sessionRef);
  const rows = querySessionRows(db, parsed, project, options);
  const row = matchSessionRows(rows, parsed.id);
  if (!row) return null;
  return { row, turns: loadAllTurns(db, row.agent, row.session_id) };
}

async function tryReadSession(sessionRef, project, options, ctx) {
  const { dbPath, exists } = prepareDbPath(ctx, { create: false });
  if (!exists) return null;
  const db = await openReadOnly(dbPath);
  if (!db) return null;
  try {
    return querySession(db, sessionRef, project, options);
  } finally {
    db.close();
  }
}

async function readSession(sessionRef, project, options, ctx) {
  const found = await tryReadSession(sessionRef, project, options, ctx);
  if (found || options.sync === false) return found;
  await syncProject(project, {}, ctx);
  return tryReadSession(sessionRef, project, options, ctx);
}

async function readSessionOrThrow(sessionRef, project, options, ctx) {
  const found = await readSession(sessionRef, project, options, ctx);
  if (!found) throw new Error(`No indexed session matches "${sessionRef}" in ${project.dir}.`);
  return found;
}

function sessionMeta(row, totalTurns) {
  return {
    agent: row.agent,
    sessionId: row.session_id,
    cwd: row.cwd,
    projectRoot: row.project_root,
    title: row.title,
    preview: row.preview,
    model: row.model,
    startedAt: row.started_at,
    lastActivity: row.last_activity,
    turnCount: row.turn_count,
    indexedAt: row.indexed_at,
    totalTurns,
  };
}

function numberOr(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

/** Read verbatim turns of one session, clipped on a turn boundary. */
export async function getSessionTurns(sessionRef, project, options = {}, ctx = defaultContext()) {
  const found = await readSessionOrThrow(sessionRef, project, options, ctx);
  const meta = sessionMeta(found.row, found.turns.length);
  const from = numberOr(options.from, 0);
  const to = numberOr(options.to, from + 19);
  const maxChars = numberOr(options.maxChars, 40000);
  const range = found.turns.filter((turn) => turn.seq >= from && turn.seq <= to);
  const fit = fitTurnsRange(range, maxChars);
  const text = formatTurnsRange(meta, range, { maxChars });
  return {
    meta,
    turns: fit.shown,
    total: found.turns.length,
    clipped: fit.clipped,
    nextFrom: fit.nextFrom,
    text,
  };
}

function addSource(sources, channel, text) {
  if (typeof text !== 'string' || !text) return;
  sources.push({ channel, text });
}

function turnSources(turn) {
  const sources = [];
  addSource(sources, 'prompt', turn.prompt);
  const replies = Array.isArray(turn.replies) ? turn.replies : [];
  for (const reply of replies) addSource(sources, 'reply', reply);
  const tools = Array.isArray(turn.tools) ? turn.tools : [];
  for (const tool of tools) {
    addSource(sources, 'tool', tool.target);
    addSource(sources, 'tool', tool.error);
  }
  return sources;
}

function findAll(text, needle) {
  const found = [];
  if (!needle) return found;
  let at = text.indexOf(needle);
  while (at >= 0) {
    found.push(at);
    at = text.indexOf(needle, at + needle.length);
  }
  return found;
}

function collectTurnHits(turn, needle, opts) {
  const sourceNeedle = opts.ignoreCase ? needle.toLowerCase() : needle;
  const hits = [];
  for (const source of turnSources(turn)) {
    const haystack = opts.ignoreCase ? source.text.toLowerCase() : source.text;
    for (const index of findAll(haystack, sourceNeedle)) {
      hits.push({
        seq: turn.seq,
        ts: turn.ts,
        channel: source.channel,
        index,
        text: source.text,
        excerpt: excerptAround(source.text, needle, index, opts.context),
      });
    }
  }
  return hits;
}

function scanAllTurns(turns, needle, opts) {
  const groups = [];
  let total = 0;
  for (const turn of turns) {
    const hits = collectTurnHits(turn, needle, opts);
    groups.push({ seq: turn.seq, hits });
    total += hits.length;
  }
  return { groups, total };
}

function capScanHits(groups, total) {
  const hits = [];
  let cut = null;
  for (const group of groups) {
    const room = SCAN_CAP - hits.length;
    if (group.hits.length > room) {
      if (hits.length === 0) {
        hits.push(...group.hits.slice(0, SCAN_CAP));
        cut = { kind: 'crowded', seq: group.seq };
      } else {
        cut = { kind: 'resume', seq: group.seq };
      }
      break;
    }
    hits.push(...group.hits);
  }
  return { hits, cut, dropped: total - hits.length };
}

/** Exhaustive literal search across a session's turns and tools. */
export async function scanSession(needle, sessionRef, project, options = {}, ctx = defaultContext()) {
  const found = await readSessionOrThrow(sessionRef, project, options, ctx);
  const meta = sessionMeta(found.row, found.turns.length);
  const lastSeq = found.turns.length ? found.turns[found.turns.length - 1].seq : 0;
  const from = numberOr(options.from, 0);
  const to = numberOr(options.to, lastSeq);
  const ignoreCase = Boolean(options.ignoreCase);
  const context = numberOr(options.context, 100);
  const rawNeedle = String(needle ?? '');
  const windowTurns = found.turns.filter((turn) => turn.seq >= from && turn.seq <= to);
  const opts = { ignoreCase, context };
  const { groups, total } = scanAllTurns(windowTurns, rawNeedle, opts);
  const capped = capScanHits(groups, total);
  const res = {
    meta,
    needle: rawNeedle,
    hits: capped.hits,
    dropped: capped.dropped,
    cut: capped.cut,
    from,
    to,
    text: '',
  };
  res.text = formatScanResult(meta, res, context);
  return res;
}

function toolSketchText(tool) {
  const head = `[tool ${pick(tool.tool, 'unknown')}] ${pick(tool.target, '')}`;
  if (tool.ok === false && tool.error) return `${head}\nerror: ${tool.error}`;
  return head;
}

function sketchTurnText(turn) {
  const lines = [];
  if (turn.prompt) lines.push(`user: ${turn.prompt}`);
  for (const reply of turn.replies) lines.push(`assistant: ${reply}`);
  for (const tool of turn.tools) lines.push(toolSketchText(tool));
  if (turn.interrupted) lines.push('[interrupted]');
  return lines.join('\n');
}

function tokenize(text) {
  const matches = foldSearchText(text).match(WORD_RE);
  if (!matches) return [];
  return matches;
}

function buildSketchDocs(turns) {
  return turns.map((turn) => {
    const text = sketchTurnText(turn);
    const tokens = tokenize(text);
    const counts = new Map();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    return { turn, text, counts, set: new Set(tokens) };
  });
}

function docFreq(docs) {
  const df = new Map();
  for (const doc of docs) {
    for (const token of doc.set) df.set(token, (df.get(token) ?? 0) + 1);
  }
  return df;
}

function docScore(doc, df, count) {
  let score = 0;
  for (const [token, tf] of doc.counts) {
    const frequency = df.get(token) ?? 1;
    const idf = Math.log((count + 1) / (frequency + 1)) + 1;
    score += (1 + Math.log(tf)) * idf;
  }
  return score;
}

function forcedReasons(doc, firstSeq, lastSeq) {
  const reasons = [];
  const seq = doc.turn.seq;
  if (seq === firstSeq) reasons.push('opening');
  if (seq === lastSeq) reasons.push('closing');
  const prompt = doc.turn.prompt;
  if (!prompt) return reasons;
  if (extractConstraints([{ text: prompt, ts: doc.turn.ts }]).length > 0) reasons.push('constraint');
  if (isCorrection(prompt)) reasons.push('correction');
  return reasons;
}

function jaccard(a, b) {
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

function nearDuplicate(set, sets) {
  for (const other of sets) {
    if (jaccard(set, other) >= 0.75) return true;
  }
  return false;
}

function scoreRemaining(remaining, docs) {
  const df = docFreq(docs);
  for (const doc of remaining) doc.score = docScore(doc, df, docs.length);
  return remaining.sort((a, b) => b.score - a.score);
}

function selectSketchDocs(docs, units) {
  const firstSeq = docs[0].turn.seq;
  const lastSeq = docs[docs.length - 1].turn.seq;
  const selected = [];
  const remaining = [];
  for (const doc of docs) {
    const reasons = forcedReasons(doc, firstSeq, lastSeq);
    if (reasons.length > 0) selected.push({ doc, reasons });
    else remaining.push(doc);
  }
  scoreRemaining(remaining, docs);
  const sets = selected.map((entry) => entry.doc.set);
  for (const doc of remaining) {
    if (selected.length >= units) break;
    if (nearDuplicate(doc.set, sets)) continue;
    selected.push({ doc, reasons: ['distinct'] });
    sets.push(doc.set);
  }
  return selected.sort((a, b) => a.doc.turn.seq - b.doc.turn.seq);
}

function clipSketchItems(selected, maxChars) {
  const cap = Math.max(240, Math.floor(maxChars / Math.max(1, selected.length)));
  return selected.map(({ doc, reasons }) => {
    const text = clip(doc.text, cap);
    return {
      seq: doc.turn.seq,
      ts: doc.turn.ts,
      prompt: doc.turn.prompt,
      replies: doc.turn.replies,
      reasons,
      text,
    };
  });
}

/** Build a small deterministic sketch of the most distinctive turns. */
export async function sketchSession(sessionRef, project, options = {}, ctx = defaultContext()) {
  const found = await readSessionOrThrow(sessionRef, project, options, ctx);
  const meta = sessionMeta(found.row, found.turns.length);
  const units = clamp(numberOr(options.units, 8), 1, 40);
  const maxChars = clamp(numberOr(options.maxChars, 8000), 500, 40000);
  const firstSeq = found.turns.length ? found.turns[0].seq : 0;
  const lastSeq = found.turns.length ? found.turns[found.turns.length - 1].seq : 0;
  const from = numberOr(options.from, firstSeq);
  const to = numberOr(options.to, lastSeq);
  const windowTurns = found.turns.filter((turn) => turn.seq >= from && turn.seq <= to);
  const selected = windowTurns.length ? selectSketchDocs(buildSketchDocs(windowTurns), units) : [];
  const items = clipSketchItems(selected, maxChars);
  const totalChars = items.reduce((sum, item) => sum + item.text.length, 0);
  const res = { meta, items, eligible: windowTurns.length, totalChars, maxChars, text: '' };
  res.text = formatSketchResult(meta, res);
  return res;
}

function mapSessionRow(row) {
  return {
    agent: row.agent,
    sessionId: row.session_id,
    cwd: row.cwd,
    projectRoot: row.project_root,
    title: row.title,
    preview: row.preview,
    model: row.model,
    startedAt: row.started_at,
    lastActivity: row.last_activity,
    turnCount: row.turn_count,
    indexedAt: row.indexed_at,
  };
}

function buildSessionFilter(project, options) {
  const where = [];
  const params = [];
  if (!options.all) {
    where.push('project_root = ?');
    params.push(projectKey(project));
  }
  if (options.agent) {
    where.push('agent = ?');
    params.push(options.agent);
  }
  const since = parseBoundOption(options.since, false);
  if (since !== null) {
    where.push('last_activity >= ?');
    params.push(since);
  }
  const until = parseBoundOption(options.until, true);
  if (until !== null) {
    where.push('last_activity <= ?');
    params.push(until);
  }
  return { where, params };
}

/** List indexed sessions newest first, optionally across all projects. */
export async function listIndexedSessions(project, options = {}, ctx = defaultContext()) {
  const limit = clamp(numberOr(options.limit, 50), 1, 200);
  const offset = Math.max(0, numberOr(options.offset, 0));
  const filter = buildSessionFilter(project, options);
  const empty = { total: 0, offset, limit, rows: [] };
  const { dbPath, exists } = prepareDbPath(ctx, { create: false });
  if (!exists) return empty;
  const db = await openReadOnly(dbPath);
  if (!db) return empty;
  try {
    const clause = filter.where.length ? ` WHERE ${filter.where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM sessions${clause}`).get(...filter.params).n;
    const rows = db
      .prepare(`SELECT * FROM sessions${clause} ORDER BY last_activity DESC LIMIT ? OFFSET ?`)
      .all(...filter.params, limit, offset);
    return { total: Number(total), offset, limit, rows: rows.map(mapSessionRow) };
  } finally {
    db.close();
  }
}

function addAgentCount(byAgent, agent, field, n) {
  const entry = byAgent[agent] ?? { sessions: 0, turns: 0, chunks: 0 };
  entry[field] = Number(n);
  byAgent[agent] = entry;
}

function gatherAgentCounts(db) {
  const byAgent = {};
  for (const field of ['sessions', 'turns', 'chunks']) {
    const rows = db.prepare(`SELECT agent, COUNT(*) AS n FROM ${field} GROUP BY agent`).all();
    for (const row of rows) addAgentCount(byAgent, row.agent, field, row.n);
  }
  return byAgent;
}

function gatherCounts(db) {
  const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  const projects = Number(db.prepare('SELECT COUNT(DISTINCT project_root) AS n FROM sessions').get().n);
  return {
    sessions: count('sessions'),
    turns: count('turns'),
    chunks: count('chunks'),
    projects,
    byAgent: gatherAgentCounts(db),
  };
}

function projectIndexedMap(db, key) {
  const map = new Map();
  const rows = db
    .prepare('SELECT agent, session_id, last_activity FROM sessions WHERE project_root = ?')
    .all(key);
  for (const row of rows) map.set(`${row.agent}\0${row.session_id}`, row.last_activity);
  return map;
}

async function statusFromDb(dbPath, key) {
  const db = await openReadOnly(dbPath);
  if (!db) return { counts: null, indexed: new Map() };
  try {
    return { counts: gatherCounts(db), indexed: projectIndexedMap(db, key) };
  } finally {
    db.close();
  }
}

function countStale(candidates, indexed) {
  let stale = 0;
  for (const candidate of candidates) {
    const prev = indexed.get(`${candidate.agent}\0${candidate.id}`);
    if (prev === undefined || prev < candidate.lastActivity) stale += 1;
  }
  return stale;
}

/** Report database health/counts and how many project sessions need indexing. */
export async function memoryStatus(project, ctx = defaultContext()) {
  const { dbPath, exists } = prepareDbPath(ctx, { create: false });
  const key = projectKey(project);
  const candidates = await findCandidates(project, { includeSelf: true }, ctx);
  const result = {
    dbPath,
    exists,
    bytes: 0,
    sizeBytes: 0,
    sessions: 0,
    turns: 0,
    chunks: 0,
    projects: 0,
    byAgent: {},
    agents: {},
    stale: 0,
    unindexed: 0,
  };
  let indexed = new Map();
  if (exists) {
    result.bytes = statSync(dbPath).size;
    const data = await statusFromDb(dbPath, key);
    if (data.counts) Object.assign(result, data.counts);
    indexed = data.indexed;
  }
  result.stale = countStale(candidates, indexed);
  result.unindexed = result.stale;
  result.sizeBytes = result.bytes;
  result.agents = result.byAgent;
  return result;
}
