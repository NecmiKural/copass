/**
 * Hermes Agent adapter (NousResearch/hermes-agent).
 *
 * Built from upstream source and funes-integrations' fixture database; not
 * verified against a live local Hermes installation.
 *
 * Store: $HERMES_HOME|~/.hermes/state.db (SQLite, WAL).
 * Schema versions vary, so existing columns are introspected via PRAGMA
 * table_info before querying. Messages are ordered strictly by `id ASC`
 * (timestamps can be non-monotonic). The store is opened read-only and never
 * takes a write lock.
 */

import { join } from 'node:path';

import { statSafe, tryJson } from '../lib/fsx.js';
import { openReadOnly } from '../lib/sqlite.js';

export const name = 'hermes';
export const label = 'Hermes';

const MAX_SESSIONS = 40;
const MAX_ERROR = 1500;
const MS_THRESHOLD = 1e11;

const TOOL_ACTIONS = new Map([
  ['terminal', ['command', ['command', 'cmd', 'code']]],
  ['bash', ['command', ['command', 'cmd', 'code']]],
  ['shell', ['command', ['command', 'cmd', 'code']]],
  ['execute_code', ['command', ['command', 'cmd', 'code']]],
  ['write_file', ['edit', ['path', 'file_path']]],
  ['patch', ['edit', ['path', 'file_path']]],
  ['edit_file', ['edit', ['path', 'file_path']]],
  ['apply_patch', ['edit', ['path', 'file_path']]],
  ['read_file', ['read', ['path', 'file_path']]],
  ['view_file', ['read', ['path', 'file_path']]],
  ['list_files', ['read', ['path', 'file_path']]],
  ['search_files', ['search', ['pattern', 'query']]],
  ['grep', ['search', ['pattern', 'query']]],
  ['web_search', ['search', ['pattern', 'query']]],
]);
const FALLBACK_KEYS = ['path', 'query', 'url'];
const TODO_TOOLS = new Set(['todo', 'todo_write']);
const PLAN_STATUS = { completed: 'done', done: 'done', in_progress: 'active', active: 'active', pending: 'pending', blocked: 'blocked' };
const STOP_MAP = {
  rate_limit: 'rate_limit',
  quota: 'quota',
  usage_limit: 'quota',
  error: 'error',
  interrupted: 'interrupted',
  aborted: 'aborted',
};
const TOOL_ERROR = /^(?:Error:|"error":)|exit code[:\s]+[1-9]\d*/im;
const EXIT_CODE = /exit code[:\s]+(-?\d+)/i;
const SESSION_COLS = ['id', 'cwd', 'started_at', 'source', 'model', 'parent_session_id', 'title', 'git_branch', 'end_reason'];
const MESSAGE_COLS = ['id', 'role', 'content', 'tool_call_id', 'tool_calls', 'tool_name', 'timestamp', 'finish_reason'];

function dbPath(ctx) {
  return join(ctx.env.HERMES_HOME || join(ctx.home, '.hermes'), 'state.db');
}

function toMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  if (n <= 0) return undefined;
  return n < MS_THRESHOLD ? n * 1000 : n;
}

function tail(text) {
  const s = String(text).trim();
  return s.length > MAX_ERROR ? s.slice(-MAX_ERROR) : s;
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
  } catch {
    return new Set();
  }
}

function selectClause(cols, wanted) {
  return wanted.map((c) => (cols.has(c) ? c : `NULL AS ${c}`)).join(', ');
}

function hasRequiredSchema(sessionCols, msgCols) {
  if (!sessionCols.has('id')) return false;
  if (!sessionCols.has('cwd')) return false;
  return msgCols.has('session_id');
}

function querySessions(db, sessionCols) {
  const where = sessionCols.has('parent_session_id') ? ' WHERE parent_session_id IS NULL' : '';
  const sql = `SELECT ${selectClause(sessionCols, SESSION_COLS)} FROM sessions${where}`;
  try {
    return db.prepare(sql).all();
  } catch {
    return [];
  }
}

function lastActivity(db, id) {
  const row = db
    .prepare("SELECT MAX(timestamp) AS last_ts FROM messages WHERE session_id = ? AND role IN ('user', 'assistant')")
    .get(id);
  return row ? toMs(row.last_ts) : undefined;
}

function firstPreview(db, id) {
  const rows = db
    .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND content IS NOT NULL ORDER BY id ASC LIMIT 5")
    .all(id);
  for (const r of rows) {
    const text = String(r.content).trim();
    if (text) return text;
  }
  return undefined;
}

function scoreCwd(project, scores, cwd) {
  if (!scores.has(cwd)) scores.set(cwd, project.match(cwd));
  return scores.get(cwd);
}

function buildCandidate(db, r, score, file, ctx) {
  const last = lastActivity(db, r.id);
  if (!last) return null;
  const sessionId = String(r.id);
  const current = Boolean(ctx.env.HERMES_SESSION_ID && ctx.env.HERMES_SESSION_ID === r.id);
  const background = Boolean(r.source && r.source !== 'cli');
  return {
    agent: name,
    id: sessionId,
    lastActivity: last,
    score,
    cwd: r.cwd,
    title: r.title || undefined,
    preview: firstPreview(db, r.id),
    current,
    background,
    ref: {
      db: file,
      startedAt: toMs(r.started_at),
      model: r.model || undefined,
      branch: r.git_branch || undefined,
      endReason: r.end_reason || undefined,
    },
  };
}

function discoverInDb(db, project, file, ctx) {
  const sessionCols = tableColumns(db, 'sessions');
  const msgCols = tableColumns(db, 'messages');
  if (!hasRequiredSchema(sessionCols, msgCols)) return [];
  const scores = new Map();
  const out = [];
  for (const r of querySessions(db, sessionCols)) {
    if (!r.id || !r.cwd) continue;
    const score = scoreCwd(project, scores, r.cwd);
    if (!score) continue;
    const candidate = buildCandidate(db, r, score, file, ctx);
    if (candidate) out.push(candidate);
  }
  return out.sort((a, b) => b.lastActivity - a.lastActivity).slice(0, MAX_SESSIONS);
}

/**
 * @param {import('../lib/project.js').Project} project
 * @param {import('./index.js').Context} ctx
 * @returns {Promise<import('./index.js').Candidate[]>}
 */
export async function findSessions(project, ctx) {
  const file = dbPath(ctx);
  if (!statSafe(file)?.isFile()) return [];
  const db = await openReadOnly(file);
  if (!db) return [];
  try {
    return discoverInDb(db, project, file, ctx);
  } finally {
    db.close();
  }
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  const parsed = tryJson(raw);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function firstValue(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function todoText(item) {
  const raw = firstValue(item, ['content', 'text', 'subject']);
  return raw === undefined ? '' : String(raw);
}

function planEvent(todos, ts) {
  const items = [];
  for (const t of todos) {
    if (!t || typeof t !== 'object') continue;
    const text = todoText(t);
    if (!text.trim()) continue;
    items.push({ text, status: PLAN_STATUS[t.status] || 'pending' });
  }
  return { kind: 'plan', ts, items };
}

function classifyTool(tool, args) {
  const spec = TOOL_ACTIONS.get(tool);
  const action = spec ? spec[0] : 'other';
  const keys = spec ? spec[1] : FALLBACK_KEYS;
  return { action, target: firstValue(args, keys) };
}

function toolCallEvent(tool, args, ts, callId) {
  const { action, target } = classifyTool(tool, args);
  const event = { kind: 'tool', tool, action, ts };
  if (target !== undefined) event.target = String(target);
  return { event, callId: typeof callId === 'string' ? callId : null };
}

function parseOneCall(call, ts) {
  const fn = call ? call.function : null;
  if (!fn || typeof fn.name !== 'string' || !fn.name) return null;
  const args = parseArgs(fn.arguments);
  if (TODO_TOOLS.has(fn.name) && Array.isArray(args.todos)) {
    return { event: planEvent(args.todos, ts), callId: null };
  }
  return toolCallEvent(fn.name, args, ts, call.id);
}

function parseToolCalls(raw, ts) {
  const parsed = tryJson(raw);
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const call of parsed) {
    const item = parseOneCall(call, ts);
    if (item) out.push(item);
  }
  return out;
}

function applyToolResult(ev, content) {
  const text = String(content);
  const exitMatch = EXIT_CODE.exec(text);
  const exit = exitMatch ? Number(exitMatch[1]) : undefined;
  const badExit = exit !== undefined && exit !== 0;
  const failed = badExit || TOOL_ERROR.test(text);
  ev.ok = !failed;
  if (exit !== undefined) ev.exit = exit;
  if (failed) ev.error = tail(text);
}

function appendAssistantRow(row, content, ts, tools, events) {
  const calls = row.tool_calls ? parseToolCalls(row.tool_calls, ts) : [];
  const hasTools = calls.some((c) => c.event.kind === 'tool');
  if (content.trim()) {
    const reply = { kind: 'reply', text: content, ts };
    if (!hasTools) reply.final = true;
    if (row.finish_reason === 'length') reply.partial = true;
    events.push(reply);
  }
  for (const c of calls) {
    if (c.callId) tools.set(c.callId, c.event);
    events.push(c.event);
  }
}

function mapRow(row, tools, events) {
  const ts = toMs(row.timestamp);
  const content = typeof row.content === 'string' ? row.content : '';
  if (row.role === 'user') {
    if (content.trim()) events.push({ kind: 'prompt', text: content, ts });
  } else if (row.role === 'assistant') {
    appendAssistantRow(row, content, ts, tools, events);
  } else if (row.role === 'tool' && tools.has(row.tool_call_id)) {
    applyToolResult(tools.get(row.tool_call_id), content);
  }
}

function stopFromEndReason(endReason, lastTs) {
  const reason = STOP_MAP[String(endReason).toLowerCase()];
  return reason ? { kind: 'stop', reason, message: String(endReason), ts: lastTs } : null;
}

function buildMeta(candidate, file) {
  const ref = candidate.ref || {};
  return {
    agent: name,
    sessionId: candidate.id,
    title: candidate.title,
    cwd: candidate.cwd,
    logFile: file,
    startedAt: ref.startedAt,
    lastActivity: candidate.lastActivity,
    model: ref.model,
    branch: ref.branch,
  };
}

/**
 * @param {import('./index.js').Candidate} candidate
 * @param {import('./index.js').Context} ctx
 */
export async function loadSession(candidate, ctx) {
  const file = (candidate.ref && candidate.ref.db) || dbPath(ctx);
  const db = await openReadOnly(file);
  if (!db) throw new Error(`Cannot open Hermes database: ${file}`);
  let rows;
  try {
    const cols = tableColumns(db, 'messages');
    rows = db.prepare(`SELECT ${selectClause(cols, MESSAGE_COLS)} FROM messages WHERE session_id = ? ORDER BY id ASC`).all(candidate.id);
  } finally {
    db.close();
  }
  const events = [];
  const tools = new Map();
  for (const row of rows) mapRow(row, tools, events);
  const stop = candidate.ref && candidate.ref.endReason ? stopFromEndReason(candidate.ref.endReason, candidate.lastActivity) : null;
  if (stop) events.push(stop);
  return { meta: buildMeta(candidate, file), events };
}

export function launch() {
  return null;
}
