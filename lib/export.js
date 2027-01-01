/**
 * export.js — portable trajectory export for assembled sessions.
 *
 * Produces Harbor ATIF v1.7 JSON, funes JSONL v1, or Markdown transcripts.
 * Sessions are redacted by default; `redact: false` is an explicit opt-out.
 */

import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { adapterByName } from '../agents/index.js';
import { assemble } from './assemble.js';
import { listIndexedSessions, memoryDbPath } from './memory.js';
import { redact, redactEvents } from './redact.js';
import { defaultContext, findCandidates } from './relay.js';
import { queryAll } from './sqlite.js';
import { renderTranscript } from './transcript.js';
import { parseDayBound } from './turns.js';

const EPOCH_ISO = '1970-01-01T00:00:00Z';
const FORMATS = new Set(['atif', 'funes', 'md']);
const FORMAT_EXT = { atif: '.json', funes: '.funes.jsonl', md: '.md' };
const UNSAFE_FILENAME = /[%<>:"/\\|?*\x00-\x1f]/g;
const HARNESS_BAD = /[^a-z0-9_-]/g;
const TURNS_SQL =
  'SELECT seq, ts, prompt, replies_json, tools_json, interrupted FROM turns WHERE agent = ? AND session_id = ? ORDER BY seq ASC';
const ISO_FRACTION = /\.\d{3}Z$/;

let tmpSeq = 0;

/** Windows-safe percent encoding of a single path component. */
export function encodeFilename(id) {
  const raw = String(id ?? '');
  if (!raw) return 'session';
  return raw.replace(
    UNSAFE_FILENAME,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

function epochMs(ts) {
  if (ts == null || ts === '') return NaN;
  const n = Number(ts);
  if (!Number.isFinite(n)) return NaN;
  if (n < 0) return NaN;
  if (n < 1e11) return n * 1000;
  return n;
}

/** RFC 3339 UTC timestamp ending in Z; invalid values fall back to the epoch. */
export function toRfc3339Utc(ts) {
  const d = new Date(epochMs(ts));
  if (Number.isNaN(d.getTime())) return EPOCH_ISO;
  return d.toISOString().replace(ISO_FRACTION, 'Z');
}

/** Deterministic synthetic tool call id (prefix kept for future namespacing). */
export function safeToolId(prefix, n) {
  void prefix;
  const num = Number.isFinite(Number(n)) ? Math.trunc(Number(n)) : 0;
  return `call_${num}`;
}

// ─── ATIF v1.7 ───────────────────────────────────────────────────────────────

function lastTs(turn, fallback) {
  const last = turn.tools.at(-1) ?? turn.replies.at(-1) ?? turn.prompt;
  return last && last.ts !== undefined ? last.ts : fallback;
}

function userStep(stepId, prompt) {
  return {
    step_id: stepId,
    timestamp: toRfc3339Utc(prompt.ts),
    source: 'user',
    message: prompt.text,
  };
}

function systemStep(stepId, ts, message) {
  return {
    step_id: stepId,
    timestamp: toRfc3339Utc(ts),
    source: 'system',
    message,
  };
}

function toolCall(tool, id) {
  return {
    tool_call_id: id,
    function_name: tool.tool ?? 'unknown',
    arguments: { target: tool.target, action: tool.action },
  };
}

function hasOutcome(tool) {
  return tool.ok !== undefined || tool.exit !== undefined || tool.error !== undefined;
}

function toolResult(tool, id) {
  const extra = { is_error: tool.ok === false };
  if (tool.exit !== undefined) extra.exit_code = tool.exit;
  return { source_call_id: id, content: tool.error ?? '', extra };
}

function agentStep(turn, ts, state, model) {
  const calls = turn.tools.map((tool) => ({ tool, id: safeToolId('tool', state.nextId++) }));
  const step = {
    step_id: state.nextStep++,
    timestamp: toRfc3339Utc(ts),
    source: 'agent',
    message: turn.replies.map((r) => r.text).join('\n\n'),
  };
  if (model) step.model_name = model;
  if (calls.length) step.tool_calls = calls.map(({ tool, id }) => toolCall(tool, id));
  const results = calls.filter(({ tool }) => hasOutcome(tool)).map(({ tool, id }) => toolResult(tool, id));
  if (results.length) step.observation = { results };
  return step;
}

function pushTurnSteps(steps, turn, state, meta) {
  if (turn.prompt) steps.push(userStep(state.nextStep++, turn.prompt));
  const hasAgent = turn.replies.length > 0 || turn.tools.length > 0;
  if (hasAgent) steps.push(agentStep(turn, lastTs(turn, meta.lastActivity), state, meta.model));
}

function compactionText(compaction) {
  if (!compaction || typeof compaction.summary !== 'string' || !compaction.summary.trim()) return null;
  return compaction.summary;
}

function stopText(stop) {
  if (!stop) return null;
  const reason = stop.reason ? ` (${stop.reason})` : '';
  const message = stop.message ? `: ${stop.message}` : '';
  const body = `${reason}${message}`;
  return body ? `Stopped${body}` : null;
}

function pushSystemSteps(steps, session, state) {
  const summary = compactionText(session?.compaction);
  if (summary) steps.push(systemStep(state.nextStep++, session.compaction.ts, summary));
  const stopped = stopText(session?.stop);
  if (stopped) steps.push(systemStep(state.nextStep++, session.stop.ts, stopped));
}

function atifExtra(meta) {
  return {
    adapter: 'copass',
    ...(meta.cwd ? { cwd: meta.cwd } : {}),
    ...(meta.branch ? { branch: meta.branch } : {}),
  };
}

/** Convert an assembled session into a Harbor ATIF v1.7 trajectory object. */
export function toAtifTrajectory(session) {
  const meta = session?.meta ?? {};
  const state = { nextStep: 1, nextId: 0 };
  const steps = [];
  for (const turn of session?.turns ?? []) pushTurnSteps(steps, turn, state, meta);
  pushSystemSteps(steps, session, state);
  if (steps.length === 0) return null;
  const agent = { name: meta.agent, version: 'unknown' };
  if (meta.model) agent.model_name = meta.model;
  return {
    schema_version: 'ATIF-v1.7',
    session_id: String(meta.sessionId),
    agent,
    steps,
    extra: atifExtra(meta),
  };
}

// ─── funes JSONL v1 ──────────────────────────────────────────────────────────

function funesSessionId(meta) {
  return String(meta.sessionId ?? '').replace(/:/g, '-');
}

function funesHarness(agent) {
  const harness = String(agent ?? 'unknown').toLowerCase().replace(HARNESS_BAD, '-');
  return harness || 'unknown';
}

function funesLine(base, seq, ts, role, blocks) {
  const line = {
    format: 1,
    session_id: base.sessionId,
    turn_uuid: `${base.sessionId}-${seq}`.replace(/:/g, '-'),
    seq,
    ts: toRfc3339Utc(ts),
    role,
    harness: base.harness,
  };
  if (base.cwd) line.cwd = base.cwd;
  if (role === 'assistant' && base.model) line.model = base.model;
  line.blocks = blocks;
  return line;
}

function textBlock(text) {
  return { block_type: 'text', text: String(text ?? '') };
}

function toolUseBlock(tool, id) {
  return {
    block_type: 'tool_use',
    tool_name: tool.tool ?? 'unknown',
    tool_use_id: id,
    text: JSON.stringify({ target: tool.target, action: tool.action }),
  };
}

function toolResultBlock(tool, id) {
  return {
    block_type: 'tool_result',
    tool_name: tool.tool ?? 'unknown',
    tool_use_id: id,
    text: tool.error ?? '',
    is_error: tool.ok === false,
  };
}

function pushFunesToolLine(lines, entry, base, state, fallbackTs) {
  const ts = entry.tool.ts ?? fallbackTs;
  lines.push(funesLine(base, state.seq++, ts, 'tool', [toolResultBlock(entry.tool, entry.id)]));
}

function pushFunesTurn(lines, turn, base, state, meta) {
  if (turn.prompt) {
    const blocks = [textBlock(turn.prompt.text)];
    lines.push(funesLine(base, state.seq++, turn.prompt.ts, 'user', blocks));
  }
  const tools = turn.tools.map((tool) => ({ tool, id: safeToolId('tool', state.nextId++) }));
  const blocks = [
    ...turn.replies.map((reply) => textBlock(reply.text)),
    ...tools.map(({ tool, id }) => toolUseBlock(tool, id)),
  ];
  if (blocks.length === 0) return;
  const ts = lastTs(turn, meta.lastActivity);
  lines.push(funesLine(base, state.seq++, ts, 'assistant', blocks));
  for (const entry of tools) pushFunesToolLine(lines, entry, base, state, ts);
}

/** Convert an assembled session into funes JSONL v1 (newline-separated turns). */
export function toFunesJsonl(session) {
  const meta = session?.meta ?? {};
  const base = {
    sessionId: funesSessionId(meta),
    harness: funesHarness(meta.agent),
    cwd: meta.cwd,
    model: meta.model,
  };
  const state = { seq: 0, nextId: 0 };
  const lines = [];
  for (const turn of session?.turns ?? []) pushFunesTurn(lines, turn, base, state, meta);
  if (lines.length === 0) return '';
  return lines.map((line) => JSON.stringify(line)).join('\n');
}

// ─── session export ──────────────────────────────────────────────────────────

function statOrNull(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function assertNotSymlinkDir(st, path) {
  if (st.isSymbolicLink()) throw new Error(`Refusing to export to symlink: ${path}`);
  if (!st.isDirectory()) throw new Error(`Export path is not a directory: ${path}`);
}

function ensureOutDir(outDir) {
  const st = statOrNull(outDir);
  if (st) return assertNotSymlinkDir(st, outDir);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  assertNotSymlinkDir(lstatSync(outDir), outDir);
}

function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${++tmpSeq}`;
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function checkFormat(format) {
  if (FORMATS.has(format)) return;
  throw new Error(`Unknown export format "${format}". Expected one of: atif, funes, md.`);
}

function parseBound(value, endOfDay) {
  if (value === undefined || value === null || value === '') return null;
  return parseDayBound(String(value), endOfDay);
}

function pickField(primary, fallback) {
  return primary ? primary : fallback;
}

function mergedMeta(loadedMeta, candidate) {
  const m = pickField(loadedMeta, {});
  return {
    ...m,
    agent: candidate.agent,
    sessionId: String(pickField(m.sessionId, candidate.id)),
    lastActivity: pickField(m.lastActivity, candidate.lastActivity),
    cwd: pickField(m.cwd, candidate.cwd),
    title: pickField(m.title, candidate.title),
    preview: pickField(m.preview, candidate.preview),
  };
}

function scrubMeta(meta, scrub) {
  if (!scrub) return meta;
  const out = { ...meta };
  if (typeof out.title === 'string') out.title = redact(out.title).text;
  if (typeof out.preview === 'string') out.preview = redact(out.preview).text;
  return out;
}

function scrubEventsIf(events, scrub) {
  return scrub ? redactEvents(events).events : events;
}

function inRange(ts, sinceMs, untilMs) {
  if (sinceMs !== null && ts < sinceMs) return false;
  if (untilMs !== null && ts > untilMs) return false;
  return true;
}

function filterCandidates(candidates, { session, sinceMs, untilMs }) {
  return candidates.filter(
    (c) => (!session || String(c.id).startsWith(session)) && inRange(c.lastActivity, sinceMs, untilMs),
  );
}

function loadedParts(loaded) {
  if (!loaded) return { meta: null, events: [] };
  return { meta: loaded.meta, events: loaded.events };
}

async function loadCandidate(candidate, scrub, ctx) {
  const adapter = adapterByName(candidate.agent);
  if (!adapter) throw new Error(`Unknown agent: ${candidate.agent}`);
  const parts = loadedParts(await adapter.loadSession(candidate, ctx));
  const meta = scrubMeta(mergedMeta(parts.meta, candidate), scrub);
  const events = scrubEventsIf(parts.events, scrub);
  return { session: assemble(meta, events), label: adapter.label, meta };
}

async function loadProjectItems(project, options, bounds, ctx, errors) {
  const candidates = await findCandidates(project, { from: options.from, includeSelf: true }, ctx);
  const filtered = filterCandidates(candidates, {
    session: options.session,
    sinceMs: bounds.since,
    untilMs: bounds.until,
  });
  const items = [];
  for (const candidate of filtered) {
    try {
      items.push(await loadCandidate(candidate, options.redact, ctx));
    } catch (err) {
      errors.push(`${candidate.agent}:${candidate.id}: ${err.message}`);
    }
  }
  return items;
}

function parseJsonValue(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseDbArray(text) {
  const value = text ? parseJsonValue(text) : null;
  return Array.isArray(value) ? value : [];
}

function addTurnEvents(events, row) {
  if (row.prompt) events.push({ kind: 'prompt', text: row.prompt, ts: row.ts });
  for (const text of parseDbArray(row.replies_json)) events.push({ kind: 'reply', text: String(text), ts: row.ts });
  for (const tool of parseDbArray(row.tools_json)) events.push({ kind: 'tool', ...tool, ts: row.ts });
  if (row.interrupted) events.push({ kind: 'interrupt', ts: row.ts });
}

function eventsFromTurnRows(rows) {
  const events = [];
  for (const row of rows) addTurnEvents(events, row);
  return events;
}

function metaFromRow(row) {
  return {
    agent: row.agent,
    sessionId: String(row.sessionId),
    cwd: row.cwd,
    title: row.title,
    preview: row.preview,
    model: row.model,
    startedAt: row.startedAt,
    lastActivity: row.lastActivity,
  };
}

async function loadIndexedItem(row, dbPath, scrub) {
  const turns = await queryAll(dbPath, TURNS_SQL, [row.agent, row.sessionId]);
  const events = scrubEventsIf(eventsFromTurnRows(turns ?? []), scrub);
  const meta = scrubMeta(metaFromRow(row), scrub);
  const adapter = adapterByName(row.agent);
  return { session: assemble(meta, events), label: adapter?.label ?? row.agent, meta };
}

function filterRowsBySession(rows, session) {
  if (!session) return rows;
  return rows.filter((row) => String(row.sessionId).startsWith(session));
}

async function loadIndexedItems(project, options, ctx, errors) {
  const query = {
    all: true,
    agent: options.from,
    since: options.since,
    until: options.until,
    limit: 200,
  };
  const listed = await listIndexedSessions(project, query, ctx);
  const dbPath = memoryDbPath(ctx);
  const rows = filterRowsBySession(listed.rows, options.session);
  const items = [];
  for (const row of rows) {
    try {
      items.push(await loadIndexedItem(row, dbPath, options.redact));
    } catch (err) {
      errors.push(`${row.agent}:${row.sessionId}: ${err.message}`);
    }
  }
  return items;
}

function renderAtifExport(session) {
  const trajectory = toAtifTrajectory(session);
  if (!trajectory) return '';
  return `${JSON.stringify(trajectory, null, 2)}\n`;
}

function renderExport(format, session, label) {
  if (format === 'atif') return renderAtifExport(session);
  if (format === 'funes') return toFunesJsonl(session);
  if (!session.turns?.length) return '';
  return renderTranscript(session, label);
}

function exportFilename(meta, format) {
  const base = `${encodeFilename(meta.agent)}--${encodeFilename(meta.sessionId)}`;
  return `${base}${FORMAT_EXT[format]}`;
}

function writeItem(item, format, outDir) {
  const rendered = renderExport(format, item.session, item.label);
  if (!rendered) return null;
  const file = join(outDir, exportFilename(item.meta, format));
  writeAtomic(file, rendered);
  return file;
}

function exportItems(items, format, outDir, errors) {
  const summary = { written: 0, skipped: 0, errors, files: [] };
  for (const item of items) {
    try {
      const file = writeItem(item, format, outDir);
      if (!file) {
        summary.skipped += 1;
        continue;
      }
      summary.written += 1;
      summary.files.push(file);
    } catch (err) {
      errors.push(`${item.meta.agent}:${item.meta.sessionId}: ${err.message}`);
    }
  }
  return summary;
}

/**
 * Export sessions from the project (or from the memory index with `all: true`).
 *
 * @param {string} outDir
 * @param {import('./project.js').Project} project
 * @param {{ format?: 'atif'|'funes'|'md', from?: string, session?: string, since?: string, until?: string, all?: boolean, redact?: boolean }} [options]
 * @param {import('../agents/index.js').Context} [ctx]
 */
export async function exportSessions(outDir, project, options = {}, ctx = defaultContext()) {
  const format = options.format ?? 'atif';
  checkFormat(format);
  const bounds = { since: parseBound(options.since, false), until: parseBound(options.until, true) };
  ensureOutDir(outDir);
  const opts = { ...options, format, redact: options.redact !== false };
  const errors = [];
  const items = opts.all
    ? await loadIndexedItems(project, opts, ctx, errors)
    : await loadProjectItems(project, opts, bounds, ctx, errors);
  return { format, outDir, ...exportItems(items, format, outDir, errors) };
}
