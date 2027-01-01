/**
 * turns.js — pure helpers that turn assembled sessions into searchable chunks,
 * parse queries and render memory results for the CLI and MCP.
 *
 * Nothing here touches the filesystem or a database.
 */

import { clip, oneLine } from './text.js';

const FOLD = {
  ç: 'c', Ç: 'c', ğ: 'g', Ğ: 'g', ı: 'i', İ: 'i', I: 'i',
  ö: 'o', Ö: 'o', ş: 's', Ş: 's', ü: 'u', Ü: 'u',
};
const FOLD_RE = /[çÇğĞıİIöÖşŞüÜ]/g;

const pick = (value, fallback) => value ?? fallback;
const orPick = (value, fallback) => value || fallback;

/** Fold Turkish letters to ASCII before lowercasing so FTS tokens match both ways. */
export function foldSearchText(text) {
  return String(text ?? '').replace(FOLD_RE, (c) => FOLD[c]).toLowerCase();
}

function chooseBoundary(s, start, maxEnd) {
  const floor = start + Math.floor((maxEnd - start) / 2);
  const nl = s.lastIndexOf('\n', maxEnd - 1);
  if (nl >= floor) return nl + 1;
  for (let i = maxEnd - 1; i >= floor; i--) {
    if (/\s/.test(s[i])) return i + 1;
  }
  return maxEnd;
}

function isHigh(c) {
  return c >= 0xd800 && c <= 0xdbff;
}

function isLow(c) {
  return c >= 0xdc00 && c <= 0xdfff;
}

function safeEnd(s, end) {
  if (end <= 0 || end >= s.length) return end;
  if (!isHigh(s.charCodeAt(end - 1))) return end;
  return isLow(s.charCodeAt(end)) ? end - 1 : end;
}

function safeStart(s, start) {
  if (start <= 0 || start >= s.length) return start;
  const c = s.charCodeAt(start);
  if (c < 0xdc00 || c > 0xdfff) return start;
  return start + 1;
}

/**
 * Split long text into overlapping chunks, preferring newline/space boundaries
 * and never cutting a UTF-16 surrogate pair.
 */
export function splitChunks(text, maxChars = 1200, overlap = 200) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return [s];
  const step = Math.max(1, maxChars);
  const ov = Math.max(0, Math.min(overlap, step - 1));
  const chunks = [];
  let start = 0;
  while (start < s.length) {
    const limit = Math.min(s.length, start + step);
    const rawEnd = limit < s.length ? chooseBoundary(s, start, limit) : limit;
    const end = Math.max(start + 1, safeEnd(s, rawEnd));
    chunks.push(s.slice(start, end));
    if (end >= s.length) break;
    const rawStart = Math.max(start + 1, end - ov);
    start = Math.max(start + 1, safeStart(s, rawStart));
    if (start > end) start = end;
  }
  return chunks;
}

function firstTs(turn, fallback) {
  if (turn.prompt && turn.prompt.ts !== undefined) return turn.prompt.ts;
  if (turn.replies.length && turn.replies[0].ts !== undefined) return turn.replies[0].ts;
  if (turn.tools.length && turn.tools[0].ts !== undefined) return turn.tools[0].ts;
  return fallback;
}

function compactTool(t) {
  const out = { tool: t.tool, action: t.action };
  if (t.target !== undefined) out.target = t.target;
  if (t.ok !== undefined) out.ok = t.ok;
  if (t.exit !== undefined) out.exit = t.exit;
  if (t.error !== undefined) out.error = t.error;
  return out;
}

function toTurnRow(turn, seq, fallback) {
  const prompt = turn.prompt ? turn.prompt.text : null;
  const replies = turn.replies.map((r) => r.text);
  const tools = turn.tools.map(compactTool);
  return {
    seq,
    ts: firstTs(turn, fallback),
    prompt,
    replies,
    tools,
    interrupted: Boolean(turn.interrupted),
  };
}

function makeChunk(seq, channel, ts, text) {
  return { seq, channel, ts, text, searchText: foldSearchText(text) };
}

function pushSplit(out, seq, channel, ts, text) {
  for (const piece of splitChunks(text)) out.push(makeChunk(seq, channel, ts, piece));
}

function toolChunkText(tool) {
  const name = tool.tool ?? 'unknown';
  const target = tool.target ?? '';
  const head = `[tool ${name}] ${target}`;
  if (tool.ok === false && tool.error) return `${head}\nerror: ${tool.error}`;
  return head;
}

function appendTurnChunks(out, turn, row) {
  if (row.prompt) pushSplit(out, row.seq, 'prompt', row.ts, row.prompt);
  turn.replies.forEach((r) => pushSplit(out, row.seq, 'reply', r.ts ?? row.ts, r.text));
  row.tools.forEach((tool) => out.push(makeChunk(row.seq, 'tool', row.ts, toolChunkText(tool))));
}

function planText(plan) {
  return plan.items
    .map((item) => `- [${pick(item.status, 'pending')}] ${item.text}`)
    .join('\n');
}

function appendPlanChunk(out, session, rows) {
  const plan = session.plan;
  if (!plan) return;
  if (!Array.isArray(plan.items) || plan.items.length === 0) return;
  const seq = Math.max(0, rows.length - 1);
  const turnTs = rows.length ? rows[seq].ts : 0;
  out.push(makeChunk(seq, 'plan', pick(plan.ts, turnTs), planText(plan)));
}

function turnDistance(cut, turn) {
  if (cut < turn.start) return turn.start - cut;
  if (cut > turn.end) return cut - turn.end;
  return 0;
}

function nearestTurnSeq(cut, rawTurns) {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < rawTurns.length; i++) {
    const dist = turnDistance(cut, rawTurns[i]);
    if (dist < bestDist) {
      best = i;
      bestDist = dist;
    }
  }
  return best;
}

function appendCompactionChunk(out, session, rows, rawTurns) {
  const compaction = session.compaction;
  if (!compaction || !compaction.summary) return;
  const seq = nearestTurnSeq(session.cut, rawTurns);
  const turnTs = rows.length ? rows[seq].ts : 0;
  pushSplit(out, seq, 'compaction', pick(compaction.ts, turnTs), compaction.summary);
}

/**
 * Extract dense turn rows and flattened searchable chunks from an assembled,
 * already-redacted session.
 */
export function extractTurnRows(session) {
  const rawTurns = session.turns ?? [];
  const fallback = session.meta && session.meta.lastActivity ? session.meta.lastActivity : 0;
  const turns = rawTurns.map((turn, seq) => toTurnRow(turn, seq, fallback));
  const chunks = [];
  rawTurns.forEach((turn, seq) => appendTurnChunks(chunks, turn, turns[seq]));
  appendPlanChunk(chunks, session, turns);
  appendCompactionChunk(chunks, session, turns, rawTurns);
  return { turns, chunks };
}

const STOP_WORDS = new Set([
  'the', 'is', 'are', 'was', 'were', 'did', 'does', 'do', 'why', 'what', 'how',
  'when', 'where', 'who', 'which', 'we', 'you', 'they', 'for', 'from', 'with',
  'about', 'that', 'this', 'and', 'or', 'in', 'on', 'of', 'to', 'a', 'an',
  'neden', 'niye', 'nasil', 'icin', 'ile', 'bir', 'bu', 'su', 've', 'veya',
  'mi', 'mu', 'da', 'de', 'ne', 'kim', 'nerede', 'zaman',
]);

const QUOTE_SPAN = /"([^"]*)"/g;
const WORD = /[\p{L}\p{N}_]+/gu;

function wordsOf(text) {
  const found = String(text ?? '').match(WORD) ?? [];
  return found.map((w) => foldSearchText(w));
}

function unique(list) {
  return [...new Set(list)];
}

function cleanPhrase(raw) {
  const words = wordsOf(raw);
  if (!words.length) return '';
  return words.join(' ');
}

function extractPhrases(raw) {
  const phrases = [];
  const rest = raw.replace(QUOTE_SPAN, (_, inner) => {
    const phrase = cleanPhrase(inner);
    if (phrase) phrases.push(phrase);
    return ' ';
  });
  return { phrases: unique(phrases), rest };
}

const quoteTerm = (term) => `"${term}"`;

function buildStrict(phrases, tokens) {
  const terms = [...phrases, ...tokens];
  if (terms.length === 0 || terms.length > 6) return null;
  return terms.map(quoteTerm).join(' AND ');
}

function buildPrefix(tokens) {
  const long = tokens.filter((t) => t.length >= 4);
  if (long.length === 0) return null;
  return long.map((t) => `"${t}"*`).join(' OR ');
}

/**
 * Turn arbitrary user text into safe FTS5 query strings. Quoted phrases stay
 * phrases; unquoted tokens are quoted and folded; stop words are dropped when
 * something more meaningful remains.
 */
export function parseSearchQuery(rawQuery) {
  const raw = String(rawQuery ?? '');
  const { phrases, rest } = extractPhrases(raw);
  let tokens = unique(wordsOf(rest));
  const filtered = tokens.filter((t) => !STOP_WORDS.has(t));
  if (filtered.length > 0 || phrases.length > 0) tokens = filtered;
  const terms = [...phrases, ...tokens];
  return {
    phrases,
    tokens,
    strict: buildStrict(phrases, tokens),
    broad: terms.length ? terms.map(quoteTerm).join(' OR ') : null,
    prefix: buildPrefix(tokens),
  };
}

const CHANNEL_ALIASES = {
  user: 'prompt',
  assistant: 'reply',
  tools: 'tool',
  prompt: 'prompt',
  reply: 'reply',
  tool: 'tool',
  plan: 'plan',
  compaction: 'compaction',
};

/** Normalize a channel name, including user/assistant/tools aliases. */
export function normalizeChannel(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  const mapped = CHANNEL_ALIASES[s];
  if (mapped) return mapped;
  throw new Error(`Unknown channel "${raw}". Valid channels: prompt, reply, tool, plan, compaction (aliases: user, assistant, tools).`);
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validYmd(y, m, d) {
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Parse a strict YYYY-MM-DD day into UTC epoch ms (start or end of day). */
export function parseDayBound(str, endOfDay = false) {
  if (typeof str !== 'string') throw new Error(`Invalid date "${str}": expected YYYY-MM-DD`);
  const match = DAY_RE.exec(str.trim());
  if (!match) throw new Error(`Invalid date "${str}": expected YYYY-MM-DD`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (!validYmd(y, m, d)) throw new Error(`Invalid date "${str}": not a calendar day`);
  const start = Date.UTC(y, m - 1, d);
  return endOfDay ? start + 86399999 : start;
}

function bucketOf(channel) {
  if (channel === 'prompt' || channel === 'reply' || channel === 'tool') return channel;
  return 'other';
}

function channelBuckets(rows) {
  const buckets = { prompt: [], reply: [], tool: [], other: [] };
  for (const row of rows) {
    const ch = bucketOf(row.channel);
    buckets[ch].push(row);
  }
  const present = ['prompt', 'reply', 'tool', 'other'].filter((ch) => buckets[ch].length > 0);
  return { buckets, present };
}

function allocateQuotas(buckets, present, poolSize) {
  const quota = { prompt: 0, reply: 0, tool: 0, other: 0 };
  const share = Math.floor(poolSize / present.length);
  for (const ch of present) quota[ch] = Math.min(share, buckets[ch].length);
  let remaining = poolSize;
  for (const ch of present) remaining -= quota[ch];
  while (remaining > 0) {
    let gave = false;
    for (const ch of present) {
      if (remaining > 0 && quota[ch] < buckets[ch].length) {
        quota[ch] += 1;
        remaining -= 1;
        gave = true;
      }
    }
    if (!gave) break;
  }
  return quota;
}

/**
 * Select up to `poolSize` rows while giving prose channels a fair share.
 * Returns the picks interleaved round-robin across channels so a later slice
 * keeps the balance.
 */
export function balanceByChannel(scoredRows, poolSize) {
  const rows = Array.isArray(scoredRows) ? scoredRows : [];
  if (rows.length === 0 || poolSize <= 0) return [];
  const { buckets, present } = channelBuckets(rows);
  const quota = allocateQuotas(buckets, present, poolSize);
  const queues = {};
  for (const ch of present) queues[ch] = buckets[ch].slice(0, quota[ch]);
  const out = [];
  while (out.length < poolSize) {
    let gave = false;
    for (const ch of present) {
      if (queues[ch].length > 0) {
        out.push(queues[ch].shift());
        gave = true;
      }
    }
    if (!gave) break;
  }
  return out;
}

function addFrame(frames, seen, role, seq, text) {
  if (typeof text !== 'string') return;
  const trimmed = text.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  frames.push({ role, seq, text: clip(trimmed, 1800) });
}

function appendReplyFrame(frames, seen, turnRow) {
  const replies = Array.isArray(turnRow.replies) ? turnRow.replies : [];
  if (replies.length === 0) return;
  addFrame(frames, seen, 'assistant', turnRow.seq, replies[replies.length - 1]);
}

/** Frames around a hit: opening prompt, closing reply, next user prompt. */
export function buildExchangeFrame(hit, turnRow, nextTurnRow) {
  if (!hit || !turnRow) return [];
  const frames = [];
  const seen = new Set();
  const hitText = String(pick(hit.text, '')).trim();
  if (hitText) seen.add(hitText);
  if (hit.channel !== 'prompt') addFrame(frames, seen, 'user', turnRow.seq, turnRow.prompt);
  appendReplyFrame(frames, seen, turnRow);
  if (nextTurnRow) addFrame(frames, seen, 'user', nextTurnRow.seq, nextTurnRow.prompt);
  return frames;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtTime(ms) {
  if (!ms) return '?';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function baseName(p) {
  return String(orPick(p, '')).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
}

function firstTruthy(values) {
  for (const value of values) {
    if (value) return value;
  }
  return '';
}

function originOf(hit) {
  if (hit.origin) return hit.origin;
  const path = firstTruthy([hit.projectRoot, hit.project_root, hit.project, hit.cwd]);
  return orPick(baseName(path), '?');
}

function sessionIdOf(row) {
  return String(pick(pick(row.sessionId, row.session_id), pick(row.id, '')));
}

function seqOf(row) {
  const n = Number(row.seq);
  return Number.isFinite(n) ? n : 0;
}

function scoreOf(row) {
  const n = Number(row.score);
  return Number.isFinite(n) ? n : 0;
}

function getArrow(sessionId, seq) {
  const n = Number.isFinite(Number(seq)) ? Number(seq) : 0;
  return `  → get ${sessionId} --from ${Math.max(0, n - 2)} --to ${n + 2}`;
}

function formatRecallBlock(hit) {
  const lines = [];
  const id = sessionIdOf(hit);
  const head = `[${fmtTime(hit.ts)}] ${hit.agent} ${originOf(hit)}/${id.slice(0, 8)} ${hit.channel}  score=${scoreOf(hit).toFixed(3)}`;
  lines.push(head);
  lines.push(getArrow(id, hit.seq));
  lines.push(String(pick(hit.text, '')));
  const frames = Array.isArray(hit.exchange) ? hit.exchange : [];
  for (const frame of frames) {
    lines.push(`  ↳ [${frame.role} seq${frame.seq}]`);
    lines.push(String(pick(frame.text, '')));
  }
  return lines.join('\n');
}

function formatRecallOneline(hit) {
  const id = sessionIdOf(hit);
  const head = `[${fmtTime(hit.ts)}] ${hit.agent} ${originOf(hit)}/${id.slice(0, 8)} ${hit.channel} score=${scoreOf(hit).toFixed(3)}`;
  const preview = oneLine(pick(hit.text, ''), 120);
  return `${head} ${getArrow(id, hit.seq).trim()} | ${preview}`;
}

const RECALL_EMPTY = 'no results\ntry rephrasing or widening --since/--until/--all';
const RECALL_FOOTER = '\nif these miss: rephrase in different words, widen --all, or drill in with `copass get`';

/** Render recall hits for the CLI and MCP. */
export function formatRecallHits(hits, { oneline = false } = {}) {
  const list = Array.isArray(hits) ? hits : [];
  if (list.length === 0) return RECALL_EMPTY;
  const body = oneline
    ? list.map(formatRecallOneline).join('\n')
    : list.map(formatRecallBlock).join('\n---\n');
  return `${body}${RECALL_FOOTER}`;
}

function toolLine(tool) {
  const head = `[tool ${pick(tool.tool, 'unknown')}] ${pick(tool.target, '')}`;
  if (tool.ok !== false) return head;
  const error = pick(tool.error, '');
  return error ? `${head} (failed): ${error}` : `${head} (failed)`;
}

function replyText(reply) {
  if (typeof reply === 'string') return reply;
  return String(reply?.text ?? '');
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function renderTurnBlock(turn) {
  const lines = [`#${turn.seq} [${fmtTime(turn.ts)}]`];
  if (turn.prompt) lines.push(`user: ${turn.prompt}`);
  for (const reply of asArray(turn.replies)) lines.push(`assistant: ${replyText(reply)}`);
  for (const tool of asArray(turn.tools)) lines.push(toolLine(tool));
  if (turn.interrupted) lines.push('[interrupted]');
  return lines.join('\n');
}

/** Pick the turns that fit in maxChars, always keeping at least the first. */
export function fitTurnsRange(turns, maxChars = 40000) {
  const ordered = Array.isArray(turns) ? turns : [];
  if (ordered.length === 0) return { shown: [], clipped: false, nextFrom: null, more: 0 };
  const shown = [];
  let used = 0;
  let index = 0;
  for (; index < ordered.length; index++) {
    const block = renderTurnBlock(ordered[index]);
    const added = block.length + (shown.length > 0 ? 2 : 0);
    if (shown.length > 0 && used + added > maxChars) break;
    shown.push(ordered[index]);
    used += added;
  }
  const more = ordered.length - shown.length;
  const nextFrom = more > 0 ? ordered[shown.length].seq : null;
  return { shown, clipped: more > 0, nextFrom, more };
}

function totalTurnsOf(meta, turns) {
  if (Number.isFinite(meta.totalTurns)) return meta.totalTurns;
  if (Number.isFinite(meta.turnCount)) return meta.turnCount;
  if (Number.isFinite(meta.turn_count)) return meta.turn_count;
  return turns.length;
}

/** Render a range of turn rows verbatim, clipping on turn boundaries. */
export function formatTurnsRange(meta, turns, { maxChars = 40000 } = {}) {
  const ordered = Array.isArray(turns) ? turns : [];
  if (ordered.length === 0) return `no turns in that range of session ${sessionIdOf(meta)}`;
  const fit = fitTurnsRange(ordered, maxChars);
  const parts = fit.shown.map(renderTurnBlock);
  if (fit.clipped) {
    parts.push(`${fit.more} more turn(s) in range not shown — read them with --from ${fit.nextFrom}`);
  }
  const total = totalTurnsOf(meta, ordered);
  const firstSeq = fit.shown[0].seq;
  const lastSeq = fit.shown[fit.shown.length - 1].seq;
  parts.push(`---\nturns ${firstSeq}-${lastSeq} of ${total}`);
  return parts.join('\n\n');
}

export function excerptAround(text, needle, index, context) {
  const at = typeof index === 'number' ? index : text.indexOf(needle);
  if (at < 0) return text.slice(0, context * 2);
  const start = Math.max(0, at - context);
  const end = Math.min(text.length, at + needle.length + context);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function scanExcerpt(hit, needle, context) {
  if (typeof hit.excerpt === 'string') return hit.excerpt;
  return excerptAround(String(hit.text ?? ''), needle, hit.index, context);
}

function formatScanHit(id, hit, needle, context) {
  const lines = [];
  lines.push(`[${fmtTime(hit.ts)}] ${hit.channel} seq${hit.seq}`);
  lines.push(getArrow(id, hit.seq));
  lines.push(scanExcerpt(hit, needle, context));
  return lines.join('\n');
}

function scanTotal(res) {
  if (Number.isFinite(res.total)) return res.total;
  const shown = Array.isArray(res.hits) ? res.hits.length : 0;
  const dropped = Number(res.dropped) || 0;
  return shown + dropped;
}

function scanCutFooter(cut) {
  if (!cut) return '';
  if (cut.kind === 'crowded') {
    return `crowded: turn seq${cut.seq} alone has more than 200 hits — narrow the needle or read that turn with \`copass get\``;
  }
  return `resume: more hits follow — use --from ${cut.seq}`;
}

/** Render literal scan hits with excerpts and a resume/crowded footer. */
export function formatScanResult(meta, res, context = 100) {
  const id = sessionIdOf(meta);
  const needle = String(res.needle ?? '');
  const hits = Array.isArray(res.hits) ? res.hits : [];
  const lines = [`scan "${needle}" in ${id} — ${scanTotal(res)} hit(s)`];
  for (const hit of hits) lines.push(formatScanHit(id, hit, needle, context));
  const footer = scanCutFooter(res.cut);
  if (footer) lines.push(footer);
  return lines.join('\n\n');
}

const SKETCH_DISCLAIMER =
  'a sketch samples: it shows what it selected, not that anything is absent — use scan for an exact literal';

function reasonsOf(item) {
  if (Array.isArray(item.reasons)) return item.reasons;
  if (typeof item.reason === 'string') return [item.reason];
  return [];
}

function formatSketchItem(id, item) {
  const tags = reasonsOf(item);
  const tag = tags.length ? ` [${tags.join(', ')}]` : '';
  const lines = [`seq${item.seq} [${fmtTime(item.ts)}]${tag}`];
  lines.push(getArrow(id, item.seq));
  lines.push(String(pick(item.text, '')));
  return lines.join('\n');
}

function sketchChars(res, items) {
  return pick(res.totalChars, items.reduce((n, item) => n + String(pick(item.text, '')).length, 0));
}

/** Render a sketch of selected turns with reasons and a sampling disclaimer. */
export function formatSketchResult(meta, res) {
  const id = sessionIdOf(meta);
  const items = pick(res.items, []);
  const eligible = pick(res.eligible, items.length);
  const maxChars = pick(res.maxChars, 8000);
  const chars = sketchChars(res, items);
  const lines = [`sketch ${id} — ${items.length} of ${eligible} turn(s) · ${chars} of ${maxChars} chars`];
  for (const item of items) lines.push(formatSketchItem(id, item));
  lines.push(SKETCH_DISCLAIMER);
  return lines.join('\n\n');
}
