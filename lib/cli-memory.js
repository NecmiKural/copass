/**
 * cli-memory.js — CLI command handlers for recall, get, scan, sketch, status,
 * index, export and sessions. Kept out of index.js so command routing stays tiny.
 */

import { adapterByName } from '../agents/index.js';
import { exportSessions } from './export.js';
import {
  getSessionTurns,
  listIndexedSessions,
  memoryStatus,
  recall,
  scanSession,
  sketchSession,
  syncProject,
} from './memory.js';
import { redact } from './redact.js';
import { findCandidates } from './relay.js';
import { oneLine } from './text.js';
import { normalizeChannel } from './turns.js';

const DIGITS = /^\d+$/;
const UUIDISH = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;
const AGENT_REF = /^[a-z0-9_-]+:[^/]+$/;

function parseNonNegative(value, flag) {
  const s = String(value);
  const n = Number(s);
  if (!DIGITS.test(s) || !Number.isSafeInteger(n)) {
    throw new Error(`${flag} must be a non-negative integer.`);
  }
  return n;
}

/** Validate a non-negative integer CLI option; undefined stays undefined. */
export function parseSeqOption(value, flag) {
  if (value === undefined || value === null) return undefined;
  return parseNonNegative(value, flag);
}

/** Validate an integer CLI option at least `min`; undefined stays undefined. */
export function parsePositiveInt(value, flag, min = 1) {
  if (value === undefined || value === null) return undefined;
  const n = parseNonNegative(value, flag);
  if (n < min) throw new Error(`${flag} must be a positive integer >= ${min}.`);
  return n;
}

function asUsage(helpers, fn) {
  try {
    return fn();
  } catch (err) {
    throw new helpers.UsageError(err.message);
  }
}

function seqOption(value, flag, helpers) {
  return asUsage(helpers, () => parseSeqOption(value, flag));
}

function intOption(value, flag, min, helpers) {
  return asUsage(helpers, () => parsePositiveInt(value, flag, min));
}

function channelOption(value, helpers) {
  return asUsage(helpers, () => normalizeChannel(value));
}

function validateAgents(values, helpers) {
  helpers.checkAgent(values.from, '--from');
  helpers.checkAgent(values.to, '--to');
  for (const excluded of values.exclude ?? []) helpers.checkAgent(excluded, '--exclude');
}

function writeLine(text) {
  process.stdout.write(`${text}\n`);
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// ─── recall ──────────────────────────────────────────────────────────────────

function recallOptions(values, helpers) {
  const kInput = values.k ?? values.limit;
  return {
    k: intOption(kInput, '--k', 1, helpers),
    agent: values.from,
    channel: channelOption(values.channel, helpers),
    since: values.since,
    until: values.until,
    all: Boolean(values.all),
    oneline: Boolean(values.oneline),
    sync: values['no-sync'] ? false : undefined,
  };
}

export async function cmdRecall(values, positionals, project, ctx, helpers) {
  validateAgents(values, helpers);
  const options = recallOptions(values, helpers);
  const result = await recall(positionals.join(' '), project, options, ctx);
  if (values.json) return writeJson(result);
  writeLine(result.text);
}

// ─── get / scan / sketch ─────────────────────────────────────────────────────

function sessionRefOf(positionals, values) {
  return positionals[0] ?? values.session;
}

function queryOptions(values, helpers) {
  return {
    from: seqOption(values.from, '--from', helpers),
    to: seqOption(values.to, '--to', helpers),
    all: Boolean(values.all),
    sync: values['no-sync'] ? false : undefined,
  };
}

export async function cmdGet(values, positionals, project, ctx, helpers) {
  const sessionRef = sessionRefOf(positionals, values);
  if (!sessionRef) throw new helpers.UsageError('get needs a session id: `copass get <session>`.');
  const options = {
    ...queryOptions(values, helpers),
    maxChars: intOption(values['max-chars'], '--max-chars', 1, helpers),
  };
  const result = await getSessionTurns(sessionRef, project, options, ctx);
  if (values.json) return writeJson(result);
  writeLine(result.text);
}

function looksLikeSessionId(value) {
  return UUIDISH.test(value) || AGENT_REF.test(value);
}

function scanOrder(positionals) {
  const first = positionals[0];
  const last = positionals.at(-1);
  if (looksLikeSessionId(first) && !looksLikeSessionId(last)) {
    return { needle: positionals.slice(1).join(' '), session: first };
  }
  return { needle: positionals.slice(0, -1).join(' '), session: last };
}

function resolveScanArgs(positionals, values) {
  if (values.session) return { needle: positionals.join(' '), session: values.session };
  return positionals.length < 2 ? null : scanOrder(positionals);
}

export async function cmdScan(values, positionals, project, ctx, helpers) {
  const args = resolveScanArgs(positionals, values);
  if (!args) {
    throw new helpers.UsageError('scan needs a literal needle and a session: `copass scan <needle> <session>`.');
  }
  const options = {
    ...queryOptions(values, helpers),
    ignoreCase: Boolean(values['ignore-case']),
    context: intOption(values.context, '--context', 0, helpers),
  };
  const result = await scanSession(args.needle, args.session, project, options, ctx);
  if (values.json) return writeJson(result);
  writeLine(result.text);
}

export async function cmdSketch(values, positionals, project, ctx, helpers) {
  const sessionRef = sessionRefOf(positionals, values);
  if (!sessionRef) throw new helpers.UsageError('sketch needs a session id: `copass sketch <session>`.');
  const options = {
    ...queryOptions(values, helpers),
    units: intOption(values.units, '--units', 1, helpers),
    maxChars: intOption(values['max-chars'], '--max-chars', 1, helpers),
  };
  const result = await sketchSession(sessionRef, project, options, ctx);
  if (values.json) return writeJson(result);
  writeLine(result.text);
}

// ─── status / index ──────────────────────────────────────────────────────────

function statusText(res) {
  const agents = Object.entries(res.byAgent)
    .map(([name, c]) => `${name} ${c.sessions}/${c.turns}/${c.chunks}`)
    .join(', ');
  const where = res.exists ? res.dbPath : `${res.dbPath} (not created)`;
  return [
    `memory    ${where}`,
    `sessions  ${res.sessions} · turns ${res.turns} · chunks ${res.chunks} · projects ${res.projects}`,
    `stale     ${res.stale}`,
    `agents    ${agents || 'none'}`,
  ].join('\n');
}

export async function cmdStatus(values, project, ctx, helpers) {
  const result = await memoryStatus(project, ctx);
  if (values.json) return writeJson(result);
  const c = helpers.paint(process.stdout);
  const body = statusText(result).replace(/^/gm, '  ');
  process.stdout.write(`\n  ${c.bold('copass memory')}\n\n${body}\n\n`);
}

export async function cmdIndex(values, project, ctx, helpers) {
  validateAgents(values, helpers);
  const result = await syncProject(project, { from: values.from, exclude: values.exclude }, ctx);
  if (values.json) return writeJson(result);
  const c = helpers.paint(process.stdout);
  process.stdout.write(
    `\n  ${c.green('✓')} indexed ${result.indexed} of ${result.total} session(s) (skipped ${result.skipped}, failed ${result.failed})\n  ${result.dbPath}\n\n`,
  );
}

// ─── sessions ────────────────────────────────────────────────────────────────

function usesIndex(values) {
  if (values.all) return true;
  return ['since', 'until', 'limit', 'offset'].some((key) => values[key] !== undefined);
}

function filterExcluded(rows, exclude) {
  if (!exclude || exclude.length === 0) return rows;
  const blocked = new Set(exclude);
  return rows.filter((row) => !blocked.has(row.agent));
}

async function indexedSessions(values, project, ctx, helpers) {
  if (!values.all) await syncProject(project, {}, ctx);
  const options = {
    all: Boolean(values.all),
    agent: values.from,
    since: values.since,
    until: values.until,
    limit: intOption(values.limit, '--limit', 1, helpers),
    offset: intOption(values.offset, '--offset', 0, helpers),
  };
  const listed = await listIndexedSessions(project, options, ctx);
  const rows = filterExcluded(listed.rows, values.exclude);
  return { rows, total: listed.total, offset: listed.offset };
}

function candidateSessions(values, project, ctx) {
  return findCandidates(
    project,
    { from: values.from, exclude: values.exclude, includeSelf: true },
    ctx,
  );
}

function publicCandidate(c) {
  const { ref, ...row } = c;
  return {
    ...row,
    title: row.title && redact(oneLine(row.title, 200)).text,
    preview: row.preview && redact(oneLine(row.preview, 200)).text,
  };
}

function rowId(row) {
  return String(row.id ?? row.sessionId);
}

function rowLabel(row) {
  const agent = adapterByName(row.agent);
  return agent ? agent.label : String(row.agent ?? '');
}

function pushIf(arr, cond, val) {
  if (cond) arr.push(val);
}

function sessionFlags(row, c) {
  const flags = [];
  pushIf(flags, row.current, c.yellow('this session'));
  pushIf(flags, row.background, c.dim('background'));
  pushIf(flags, row.score < 3 && Boolean(row.cwd), c.dim(row.cwd));
  return flags;
}

function sessionText(row, c) {
  if (row.title) return oneLine(row.title, 50);
  return c.dim(oneLine(row.preview ?? '', 50));
}

function renderSessionRow(row, now, c, helpers) {
  const flags = sessionFlags(row, c);
  const tail = flags.length ? `  ${flags.join(' ')}` : '';
  const label = rowLabel(row).padEnd(20);
  const ago = helpers.ago(row.lastActivity ?? 0, now).padEnd(12);
  return `  ${c.cyan(label)} ${ago} ${c.dim(rowId(row).slice(0, 8))}  ${sessionText(row, c)}${tail}`;
}

function trailerLine(page) {
  if (!page || page.total <= page.offset + page.rows.length) return null;
  const start = page.offset + 1;
  const end = page.offset + page.rows.length;
  return `\n  Showing ${start}-${end} of ${page.total} (continue with --offset ${end})`;
}

function printSessions(rows, project, helpers, page) {
  const c = helpers.paint(process.stdout);
  const now = Date.now();
  const lines = [`\n  ${c.bold('copass')} — sessions for ${c.dim(project.dir)}\n`];
  if (!rows.length) lines.push('  None found.');
  const shown = page ? rows : rows.slice(0, 20);
  for (const row of shown) lines.push(renderSessionRow(row, now, c, helpers));
  const trailer = trailerLine(page);
  if (trailer) lines.push(c.dim(trailer));
  process.stdout.write(`${lines.join('\n')}\n\n`);
}

export async function cmdSessions(values, project, ctx, helpers) {
  validateAgents(values, helpers);
  const indexed = usesIndex(values);
  const page = indexed ? await indexedSessions(values, project, ctx, helpers) : null;
  const rows = page ? page.rows : await candidateSessions(values, project, ctx);
  if (values.json) return writeJson(indexed ? rows : rows.map(publicCandidate));
  printSessions(rows, project, helpers, page);
}

// ─── export ──────────────────────────────────────────────────────────────────

function exportText(res, helpers) {
  const c = helpers.paint(process.stdout);
  const lines = [
    '',
    `  ${c.green('✓')} exported ${res.written} session(s) as ${res.format}`,
    `  To      ${res.outDir}`,
  ];
  if (res.skipped) lines.push(`  Skipped ${res.skipped}`);
  if (res.errors.length) lines.push(`  Errors  ${res.errors.length}`);
  for (const file of res.files) lines.push(`  ${file}`);
  lines.push('');
  return lines.join('\n');
}

export async function cmdExport(values, positionals, project, ctx, helpers) {
  validateAgents(values, helpers);
  const outDir = positionals[0];
  if (!outDir) throw new helpers.UsageError('export needs an output directory: `copass export <out-dir>`.');
  const options = {
    format: values.format ?? 'atif',
    from: values.from,
    session: values.session,
    since: values.since,
    until: values.until,
    all: Boolean(values.all),
    redact: !values['no-redact'],
  };
  const result = await exportSessions(outDir, project, options, ctx);
  if (values.json) return writeJson(result);
  process.stdout.write(`${exportText(result, helpers)}\n`);
}
