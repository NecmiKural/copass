import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import * as claude from '../agents/claude-code.js';
import { assemble } from '../lib/assemble.js';
import { resolveProject } from '../lib/project.js';
import { openReadOnly, openReadWrite } from '../lib/sqlite.js';
import {
  buildExchangeFrame,
  extractTurnRows,
  formatRecallHits,
  formatTurnsRange,
  balanceByChannel,
  parseDayBound,
  parseSearchQuery,
  normalizeChannel,
  foldSearchText,
  splitChunks,
} from '../lib/turns.js';
import {
  getSessionTurns,
  listIndexedSessions,
  memoryDbPath,
  memoryStatus,
  recall,
  scanSession,
  sketchSession,
  syncProject,
} from '../lib/memory.js';
import { fixtureContext, tempDir, writeTree } from './helpers.js';

const MAIN = '11111111-2222-4333-8444-555555555555';
const NOISE = '22222222-2222-4333-8444-555555555555';
const LONG = '33333333-2222-4333-8444-555555555555';
const TURNS = '44444444-2222-4333-8444-555555555555';
const SCAN = '55555555-2222-4333-8444-555555555555';
const CROWD = '66666666-2222-4333-8444-555555555555';
const SKETCH = '77777777-2222-4333-8444-555555555555';
const LATER = '88888888-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const HERMES = 'hermes-session-1';

const at = (day, hour = 9, minute = 0) => Date.UTC(2026, 9, day, hour, minute);
const fake = (prefix, body) => `${prefix}${body}`;
let uid = 0;

function rec(id, cwd, type, ts, extra = {}) {
  return {
    type,
    timestamp: new Date(ts).toISOString(),
    sessionId: id,
    cwd,
    isSidechain: false,
    uuid: `u-${uid++}`,
    ...extra,
  };
}

function userRec(id, cwd, ts, text) {
  return rec(id, cwd, 'user', ts, { message: { role: 'user', content: text } });
}

function assistantRec(id, cwd, ts, text) {
  return rec(id, cwd, 'assistant', ts, {
    message: {
      id: `m-${uid++}`,
      model: 'claude-sonnet-4',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }],
    },
  });
}

function toolRecords(id, cwd, ts, name, input, ok = true, error) {
  const toolId = `tool-${uid++}`;
  const call = rec(id, cwd, 'assistant', ts, {
    message: {
      id: `m-${uid++}`,
      model: 'claude-sonnet-4',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: toolId, name, input }],
    },
  });
  const result = rec(id, cwd, 'user', ts + 1, {
    toolUseResult: {},
    sourceToolAssistantUUID: 'x',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolId, is_error: !ok, content: error || 'ok' }],
    },
  });
  return [call, result];
}

function claudeFile(projectDir, id) {
  return `.claude/projects/${claude.sanitize(projectDir)}/${id}.jsonl`;
}

function writeClaude(home, projectDir, id, records) {
  writeTree(home, { [claudeFile(projectDir, id)]: records });
}

async function writeHermes(home, projectDir, id, prompt, reply, ts) {
  const dbPath = join(home, '.hermes', 'state.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = await openReadWrite(dbPath);
  if (!db) throw new Error('sqlite unavailable');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, cwd TEXT, started_at REAL);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        tool_call_id TEXT,
        tool_calls TEXT,
        tool_name TEXT,
        timestamp REAL NOT NULL,
        reasoning TEXT,
        reasoning_content TEXT
      );
    `);
    db.prepare('INSERT OR REPLACE INTO sessions (id, cwd, started_at) VALUES (?, ?, ?)').run(id, projectDir, ts / 1000);
    const insert = db.prepare(
      'INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp, reasoning, reasoning_content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run(id, 'user', prompt, null, null, null, ts / 1000, null, null);
    insert.run(id, 'assistant', reply, null, null, null, (ts + 60_000) / 1000, null, null);
  } finally {
    db.close();
  }
}

function mainRecords(projectDir) {
  const cwd = projectDir;
  const id = MAIN;
  return [
    userRec(id, cwd, at(20, 10, 0), 'Why did we choose the main store?'),
    assistantRec(id, cwd, at(20, 10, 1), 'We pick postgres because the audit log needs transactions.'),
    userRec(id, cwd, at(20, 10, 5), 'Now wire the migration script'),
    assistantRec(id, cwd, at(20, 10, 6), 'Migration wired. Çalışıyor and şifre handling are verified.'),
    ...toolRecords(id, cwd, at(20, 10, 7), 'Bash', { command: 'node scripts/backfill.js' }),
    userRec(id, cwd, at(20, 10, 10), 'go with option 2'),
    assistantRec(id, cwd, at(20, 10, 11), 'Going with option 2: separate read replica.'),
    userRec(id, cwd, at(20, 10, 12), 'Remember the token for later'),
    assistantRec(id, cwd, at(20, 10, 13), 'Noted.'),
    rec(id, cwd, 'user', at(20, 10, 14), {
      message: { role: 'user', content: '[Request interrupted by user]' },
    }),
  ];
}

function noiseRecords(projectDir) {
  const cwd = projectDir;
  const id = NOISE;
  const records = [];
  for (let i = 0; i < 60; i++) {
    const ts = at(19, 9, i);
    records.push(userRec(id, cwd, ts, `Noise step ${i}`));
    records.push(
      ...toolRecords(id, cwd, ts + 10_000, 'Bash', { command: 'echo postgres postgres postgres' }),
    );
  }
  return records;
}

function longRecords(projectDir) {
  const cwd = projectDir;
  const id = LONG;
  const records = [];
  const filler = 'lorem ipsum dolor sit amet '.repeat(90);
  for (let i = 0; i < 25; i++) {
    const ts = at(22, 9, i * 2);
    records.push(userRec(id, cwd, ts, `Long turn ${i}`));
    records.push(assistantRec(id, cwd, ts + 1000, `Reply ${i}: ${filler}`));
  }
  return records;
}

function turnsRecords(projectDir) {
  const cwd = projectDir;
  const id = TURNS;
  const records = [];
  for (let i = 0; i < 25; i++) {
    const ts = at(24, 9, i);
    records.push(userRec(id, cwd, ts, `Turn ${i} widget`));
    records.push(assistantRec(id, cwd, ts + 1000, `Reply ${i} widget`));
  }
  return records;
}

function scanRecords(projectDir) {
  const cwd = projectDir;
  const id = SCAN;
  return [
    userRec(id, cwd, at(23, 9, 0), `${'boom '.repeat(90)}literal a.*b marker`),
    assistantRec(id, cwd, at(23, 9, 1), 'Needle Case marker'),
    userRec(id, cwd, at(23, 9, 2), 'boom '.repeat(90)),
    assistantRec(id, cwd, at(23, 9, 3), 'ok'),
    userRec(id, cwd, at(23, 9, 4), 'boom '.repeat(90)),
    assistantRec(id, cwd, at(23, 9, 5), 'ok'),
  ];
}

function crowdRecords(projectDir) {
  const cwd = projectDir;
  const id = CROWD;
  return [
    userRec(id, cwd, at(23, 10, 0), 'bang '.repeat(250)),
    assistantRec(id, cwd, at(23, 10, 1), 'done'),
  ];
}

function sketchRecords(projectDir) {
  const cwd = projectDir;
  const id = SKETCH;
  const errorTurn = (minute) => {
    const ts = at(24, 11, minute);
    return [
      userRec(id, cwd, ts, 'Retry the failing build'),
      assistantRec(id, cwd, ts + 1000, 'Error: missing module foo'),
      ...toolRecords(id, cwd, ts + 2000, 'Bash', { command: 'npm run build' }, false, 'Error: missing module foo'),
    ];
  };
  return [
    userRec(id, cwd, at(24, 11, 0), 'Build the exporter tool'),
    assistantRec(id, cwd, at(24, 11, 1), 'Starting the exporter.'),
    userRec(id, cwd, at(24, 11, 2), "Don't touch the database migrations."),
    assistantRec(id, cwd, at(24, 11, 3), 'Understood.'),
    userRec(id, cwd, at(24, 11, 4), 'no, use CSV instead of JSON.'),
    assistantRec(id, cwd, at(24, 11, 5), 'Switched to CSV.'),
    ...errorTurn(6),
    ...errorTurn(8),
    ...errorTurn(10),
    userRec(id, cwd, at(24, 11, 12), 'Implement UTF-8 BOM header streaming for CSV export'),
    assistantRec(id, cwd, at(24, 11, 13), 'The exporter now streams BOM headers.'),
    ...toolRecords(id, cwd, at(24, 11, 13) + 500, 'Bash', { command: 'npm run build -- --csv' }),
    userRec(id, cwd, at(24, 11, 14), 'Document the exporter flags'),
    assistantRec(id, cwd, at(24, 11, 15), 'Documented the flags.'),
    userRec(id, cwd, at(24, 11, 16), 'Run the final verification'),
    assistantRec(id, cwd, at(24, 11, 17), 'All checks pass.'),
  ];
}

async function buildWorld() {
  const home = tempDir('copass-mem-home-');
  const projectDir = join(tempDir('copass-mem-proj-'), 'app');
  const otherDir = join(tempDir('copass-mem-other-'), 'other');
  writeTree(projectDir, { 'README.md': 'x' });
  writeTree(otherDir, { 'README.md': 'x' });
  writeClaude(home, projectDir, MAIN, mainRecords(projectDir));
  writeClaude(home, projectDir, NOISE, noiseRecords(projectDir));
  writeClaude(home, projectDir, LONG, longRecords(projectDir));
  writeClaude(home, projectDir, TURNS, turnsRecords(projectDir));
  writeClaude(home, projectDir, SCAN, scanRecords(projectDir));
  writeClaude(home, projectDir, CROWD, crowdRecords(projectDir));
  writeClaude(home, projectDir, SKETCH, sketchRecords(projectDir));
  writeClaude(
    home,
    projectDir,
    LATER,
    [
      userRec(LATER, projectDir, at(25, 9, 0), 'postgres later decision for replica'),
      assistantRec(LATER, projectDir, at(25, 9, 1), 'Later postgres choice finalized.'),
    ],
  );
  writeClaude(
    home,
    otherDir,
    OTHER,
    [
      userRec(OTHER, otherDir, at(21, 9, 0), 'postgres decision in another project'),
      assistantRec(OTHER, otherDir, at(21, 9, 1), 'Other project also picked postgres.'),
    ],
  );
  await writeHermes(
    home,
    projectDir,
    HERMES,
    'Hermes chose postgres pooling for memory',
    'Hermes confirms postgres pooling.',
    at(21, 10, 0),
  );
  const ctx = fixtureContext(home);
  const project = resolveProject(projectDir);
  const otherProject = resolveProject(otherDir);
  return { home, projectDir, otherDir, ctx, project, otherProject };
}

test('turns helpers: folding, chunking, query parsing, channels and dates', () => {
  assert.equal(foldSearchText('Çalışıyor İstanbul ŞİFRE'), 'calisiyor istanbul sifre');
  assert.deepEqual(splitChunks('short', 1200, 200), ['short']);
  const longText = `${'a'.repeat(1190)}\n${'b'.repeat(1190)}`;
  const chunks = splitChunks(longText, 1200, 200);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 1200));
  assert.ok(chunks[1].startsWith(chunks[0].slice(-50, -1)));
  const emoji = `${'x'.repeat(5)}😀${'y'.repeat(20)}`;
  for (const piece of splitChunks(emoji, 6, 2)) {
    assert.equal(piece.includes('\ud83d') && !piece.includes('😀'), false, 'no lone surrogate');
  }
  for (const piece of splitChunks(emoji, 8, 2)) {
    assert.equal(piece.includes('\ud83d') && !piece.includes('😀'), false, 'no lone surrogate');
  }
  assert.deepEqual(splitChunks('', 10, 2), ['']);
  const bareRow = [{ agent: 'x', sessionId: 'abcdef123456', seq: 0, channel: 'reply', ts: 0, score: 1, text: 'hello' }];
  assert.match(formatRecallHits(bareRow), /\?\/abcdef12/);
  assert.match(formatRecallHits([{}, { agent: 'y', ts: 0, channel: 'tool', text: 't' }]), /no results|score=/);

  const parsed = parseSearchQuery('why did we pick "audit log" AND --return src/foo.js C++');
  assert.deepEqual(parsed.phrases, ['audit log']);
  assert.ok(parsed.tokens.includes('pick'));
  assert.ok(!parsed.tokens.includes('why'));
  assert.equal(parsed.strict, null, 'more than six terms has no strict tier');
  assert.ok(parsed.broad.includes(' OR '));
  assert.ok(parsed.prefix.includes('"pick"*'));
  const short = parseSearchQuery('why did we pick "audit log"');
  assert.ok(short.strict.includes('"audit log"'));
  assert.match(short.strict, / AND /);
  assert.equal(parseSearchQuery('AND OR').tokens.join(','), 'and,or', 'stop words survive when alone');

  assert.equal(normalizeChannel('user'), 'prompt');
  assert.equal(normalizeChannel('assistant'), 'reply');
  assert.equal(normalizeChannel('tools'), 'tool');
  assert.equal(normalizeChannel(''), null);
  assert.throws(() => normalizeChannel('bogus'), /Unknown channel/);

  assert.equal(parseDayBound('2026-10-25'), Date.UTC(2026, 9, 25));
  assert.equal(parseDayBound('2026-10-25', true), Date.UTC(2026, 9, 25, 23, 59, 59, 999));
  assert.throws(() => parseDayBound('2026-02-31'), /calendar|Invalid date/i);
  assert.throws(() => parseDayBound('2026-9-1'), /Invalid date/i);
  assert.throws(() => parseDayBound('2026-13-01'), /calendar|Invalid date/i);
  assert.throws(() => parseDayBound('2026-01-32'), /calendar|Invalid date/i);
  assert.throws(() => parseDayBound('2026-00-10'), /calendar|Invalid date/i);
  assert.throws(() => parseDayBound(123), /Invalid date/i);

  const balanced = balanceByChannel(
    [
      { channel: 'tool', id: 1 },
      { channel: 'tool', id: 2 },
      { channel: 'tool', id: 3 },
      { channel: 'reply', id: 4 },
      { channel: 'prompt', id: 5 },
    ],
    4,
  );
  assert.equal(balanced.length, 4);
  assert.ok(balanced.some((r) => r.channel === 'reply'));
  assert.ok(balanced.some((r) => r.channel === 'prompt'));
  assert.deepEqual(balanceByChannel([], 4), []);
  assert.deepEqual(balanceByChannel([{ channel: 'tool' }], 0), []);
});

test('turns extraction handles plan, compaction, fallback timestamps and exchange frames', () => {
  const session = assemble(
    { agent: 'a', sessionId: 's', lastActivity: 50 },
    [
      { kind: 'prompt', text: 'first', ts: 1000 },
      { kind: 'reply', text: 'reply', ts: 1100 },
      { kind: 'tool', tool: 'Bash', action: 'command', target: 'ls', ok: true, ts: 1200 },
      { kind: 'plan', items: [{ text: 'one', status: 'done' }, { text: 'two' }], ts: 1250 },
      { kind: 'prompt', text: 'second', ts: 2000 },
    ],
  );
  const extracted = extractTurnRows(session);
  assert.equal(extracted.turns.length, 2);
  assert.ok(extracted.chunks.some((c) => c.channel === 'plan' && c.text.includes('two')));
  assert.ok(extracted.chunks.some((c) => c.channel === 'tool' && c.text === '[tool Bash] ls'));

  const withCompaction = assemble(
    { agent: 'a', sessionId: 's2', lastActivity: 50 },
    [
      { kind: 'prompt', text: 'p0', ts: 1000 },
      { kind: 'reply', text: 'r0', ts: 1100 },
      { kind: 'compaction', summary: 'summary text', ts: 1200 },
      { kind: 'prompt', text: 'p1', ts: 1300 },
    ],
  );
  const compacted = extractTurnRows(withCompaction);
  assert.ok(compacted.chunks.some((c) => c.channel === 'compaction' && c.text === 'summary text'));

  const earlyCompaction = assemble(
    { agent: 'a', sessionId: 's3', lastActivity: 50 },
    [
      { kind: 'compaction', summary: 'early summary', ts: 900 },
      { kind: 'prompt', text: 'after', ts: 1000 },
    ],
  );
  assert.ok(extractTurnRows(earlyCompaction).chunks.some((c) => c.channel === 'compaction'));

  const insideCompaction = assemble(
    { agent: 'a', sessionId: 's4', lastActivity: 50 },
    [
      { kind: 'prompt', text: 'p0', ts: 1000 },
      { kind: 'prompt', text: 'p1', ts: 1100 },
      { kind: 'prompt', text: 'p2', ts: 1200 },
      { kind: 'compaction', summary: 'mid summary', ts: 1250 },
      { kind: 'reply', text: 'r2', ts: 1300 },
    ],
  );
  assert.ok(extractTurnRows(insideCompaction).chunks.some((c) => c.channel === 'compaction'));

  const synthetic = {
    meta: { lastActivity: 9 },
    turns: [
      { prompt: null, replies: [], tools: [{ tool: 'X', action: 'other', target: 't', ts: 55 }], interrupted: false },
      { prompt: null, replies: [{ text: 'r', ts: 66 }], tools: [], interrupted: true },
      { prompt: null, replies: [], tools: [], interrupted: false },
    ],
    plan: null,
    compaction: null,
    cut: -1,
  };
  const rows = extractTurnRows(synthetic).turns;
  assert.equal(rows[0].ts, 55);
  assert.equal(rows[1].ts, 66);
  assert.equal(rows[2].ts, 9);
  assert.equal(rows[1].interrupted, true);

  const empty = extractTurnRows({ meta: {}, turns: [], plan: { items: [] }, compaction: null, cut: -1 });
  assert.deepEqual(empty.chunks, []);
  assert.deepEqual(buildExchangeFrame(null, null, null), []);
  assert.deepEqual(buildExchangeFrame({ text: 'x' }, null, null), []);
  const frames = buildExchangeFrame(
    { channel: 'tool', text: 'hit' },
    { seq: 1, prompt: 'open', replies: ['middle', 'close'] },
    { seq: 2, prompt: 'next' },
  );
  assert.deepEqual(frames, [
    { role: 'user', seq: 1, text: 'open' },
    { role: 'assistant', seq: 1, text: 'close' },
    { role: 'user', seq: 2, text: 'next' },
  ]);
  assert.deepEqual(
    buildExchangeFrame({ channel: 'prompt' }, { seq: 0, prompt: 'same', replies: [] }, null),
    [],
  );
});

test('syncProject indexes incrementally and re-indexes updates without doubling chunks', async () => {
  const home = tempDir('copass-sync-home-');
  const projectDir = join(tempDir('copass-sync-proj-'), 'app');
  writeTree(projectDir, { 'README.md': 'x' });
  const id = MAIN;
  const base = [
    userRec(id, projectDir, at(20, 9, 0), 'First prompt about widgets'),
    assistantRec(id, projectDir, at(20, 9, 1), 'First reply about widgets'),
  ];
  writeClaude(home, projectDir, id, base);
  const ctx = fixtureContext(home);
  const project = resolveProject(projectDir);

  const first = await syncProject(project, {}, ctx);
  assert.equal(first.indexed, 1);
  assert.equal(first.skipped, 0);
  assert.equal(first.failed, 0);
  assert.equal(first.total, 1);
  assert.equal(first.dbPath, memoryDbPath(ctx));

  const second = await syncProject(project, {}, ctx);
  assert.equal(second.indexed, 0);
  assert.equal(second.skipped, 1);

  const updated = [
    ...base,
    userRec(id, projectDir, at(20, 9, 2), 'Second prompt later'),
    assistantRec(id, projectDir, at(20, 9, 3), 'Second reply later'),
  ];
  writeClaude(home, projectDir, id, updated);
  const third = await syncProject(project, {}, ctx);
  assert.equal(third.indexed, 1);
  assert.equal(third.skipped, 0);

  const db = await openReadOnly(first.dbPath);
  try {
    const turns = db.prepare('SELECT COUNT(*) AS n FROM turns WHERE session_id = ?').get(id).n;
    const firstChunks = db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE session_id = ? AND text LIKE ?').get(id, '%First prompt%').n;
    const chunkCount = db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE session_id = ?').get(id).n;
    const ftsCount = db.prepare('SELECT COUNT(*) AS n FROM chunks_fts').get().n;
    assert.equal(Number(turns), 2);
    assert.equal(Number(firstChunks), 1, 'old chunks are replaced, not duplicated');
    assert.equal(Number(chunkCount), Number(ftsCount));
  } finally {
    db.close();
  }
});

test('secrets are redacted before they reach memory.sqlite', async () => {
  const home = tempDir('copass-sec-home-');
  const projectDir = join(tempDir('copass-sec-proj-'), 'app');
  writeTree(projectDir, { 'README.md': 'x' });
  const anthropic = fake('sk-ant-', 'api03-abcdefghijklmnopqrstuvwxyz012345');
  const openai = fake('sk-', 'proj-abcdefghijklmnopqrstuvwxyz0123456789');
  const id = MAIN;
  writeClaude(home, projectDir, id, [
    userRec(id, projectDir, at(20, 9, 0), `Use key ${anthropic} and OPENAI_API_KEY=supersecretvalue12345`),
    assistantRec(id, projectDir, at(20, 9, 1), `Also OPENAI_API_KEY=${openai}`),
    ...toolRecords(id, projectDir, at(20, 9, 2), 'Bash', { command: `curl -H "Authorization: Bearer ${anthropic}"` }, false, `failed with ${anthropic}`),
    { type: 'custom-title', customTitle: `Secret title ${anthropic}`, sessionId: id },
  ]);
  const ctx = fixtureContext(home);
  const project = resolveProject(projectDir);
  const synced = await syncProject(project, {}, ctx);
  assert.equal(synced.indexed, 1);
  const db = await openReadOnly(synced.dbPath);
  try {
    const sessions = db.prepare('SELECT title, preview FROM sessions').all();
    const turns = db.prepare('SELECT prompt, replies_json, tools_json FROM turns').all();
    const chunks = db.prepare('SELECT text FROM chunks').all();
    const dump = JSON.stringify({ sessions, turns, chunks });
    assert.ok(!dump.includes(anthropic), 'anthropic key never stored');
    assert.ok(!dump.includes(openai), 'openai key never stored');
    assert.ok(!dump.includes('supersecretvalue12345'), 'assignment secret never stored');
    assert.ok(dump.includes('[redacted:'));
  } finally {
    db.close();
  }
});

test('recall: English/Turkish folding, punctuation safety, exchange framing and balanced channels', async () => {
  const world = await buildWorld();
  const { project, ctx } = world;

  const english = await recall('why did we pick postgres', project, {}, ctx);
  assert.ok(english.hits.length > 0);
  assert.ok(english.hits.some((h) => h.text.includes('postgres')));
  assert.equal(english.synced.indexed > 0, true);
  assert.match(english.text, /→ get /);
  assert.match(english.text, /if these miss: rephrase in different words/);

  const turkish = await recall('calisiyor', project, { sync: false }, ctx);
  assert.ok(turkish.hits.some((h) => h.text.includes('Çalışıyor')));
  const sifre = await recall('sifre', project, { sync: false }, ctx);
  assert.ok(sifre.hits.some((h) => h.text.includes('şifre')));

  const weird = await recall('--return AND src/a.js C++', project, { sync: false }, ctx);
  assert.ok(Array.isArray(weird.hits));

  const phrase = await recall('"audit log"', project, { sync: false }, ctx);
  assert.ok(phrase.hits.some((h) => h.text.includes('audit log')));
  const mixedPhrase = await recall('"zzz yyy" postgres', project, { sync: false }, ctx);
  assert.ok(mixedPhrase.hits.length > 0);

  const backfill = await recall('backfill', project, { sync: false }, ctx);
  const framed = backfill.hits.find((h) => h.channel === 'tool' && h.seq === 1);
  assert.ok(framed, 'tool hit found');
  assert.deepEqual(framed.exchange.map((f) => [f.role, f.seq]), [
    ['user', 1],
    ['assistant', 1],
    ['user', 2],
  ]);
  assert.match(framed.exchange[0].text, /migration script/);
  assert.match(framed.exchange[1].text, /Çalışıyor/);
  assert.equal(framed.exchange[2].text, 'go with option 2');

  const pooled = await recall('postgres', project, { sync: false }, ctx);
  assert.ok(pooled.hits.some((h) => h.channel === 'reply' && h.text.includes('audit log')));
  assert.ok(pooled.hits.some((h) => h.channel === 'prompt'));

  const online = await recall('postgres', project, { sync: false, oneline: true }, ctx);
  assert.ok(online.text.split('\n').every((line) => line.length > 0));
  assert.ok(!online.hits.some((h) => h.exchange));
});

test('recall filters: --all, agent, channel aliases, date bounds and exclusion', async () => {
  const world = await buildWorld();
  const { project, otherProject, ctx } = world;
  await syncProject(project, {}, ctx);
  await syncProject(otherProject, {}, ctx);

  const current = await recall('postgres', project, { sync: false }, ctx);
  assert.ok(current.hits.some((h) => h.sessionId === MAIN));
  assert.ok(!current.hits.some((h) => h.sessionId === OTHER));

  const all = await recall('postgres', project, { sync: false, all: true }, ctx);
  assert.ok(all.hits.some((h) => h.sessionId === OTHER));

  const hermes = await recall('postgres', project, { sync: false, agent: 'hermes' }, ctx);
  assert.ok(hermes.hits.length > 0);
  assert.ok(hermes.hits.every((h) => h.agent === 'hermes'));

  const userChannel = await recall('postgres', project, { sync: false, channel: 'user' }, ctx);
  assert.ok(userChannel.hits.length > 0);
  assert.ok(userChannel.hits.every((h) => h.channel === 'prompt'));
  const assistantChannel = await recall('postgres', project, { sync: false, channel: 'assistant' }, ctx);
  assert.ok(assistantChannel.hits.length > 0);
  assert.ok(assistantChannel.hits.every((h) => h.channel === 'reply'));
  const toolChannel = await recall('postgres', project, { sync: false, channel: 'tools' }, ctx);
  assert.ok(toolChannel.hits.length > 0);
  assert.ok(toolChannel.hits.every((h) => h.channel === 'tool'));
  await assert.rejects(() => recall('postgres', project, { sync: false, channel: 'nope' }, ctx), /Unknown channel/);

  const since = await recall('postgres', project, { sync: false, since: '2026-10-25' }, ctx);
  assert.ok(since.hits.length > 0);
  assert.ok(since.hits.every((h) => h.sessionId === LATER));
  const until = await recall('postgres', project, { sync: false, until: '2026-10-20' }, ctx);
  assert.ok(until.hits.some((h) => h.sessionId === MAIN));
  assert.ok(!until.hits.some((h) => h.sessionId === LATER));

  const excluded = await recall('backfill', project, {
    sync: false,
    excludeSession: { agent: 'claude-code', sessionId: MAIN },
  }, ctx);
  assert.equal(excluded.hits.length, 0);
  const excludedByString = await recall('backfill', project, { sync: false, excludeSession: MAIN }, ctx);
  assert.equal(excludedByString.hits.length, 0);
  const excludedNoAgent = await recall('backfill', project, {
    sync: false,
    excludeSession: { sessionId: MAIN },
  }, ctx);
  assert.equal(excludedNoAgent.hits.length, 0);
  const excludedEmpty = await recall('backfill', project, { sync: false, excludeSession: {} }, ctx);
  assert.ok(excludedEmpty.hits.length > 0);
  await assert.rejects(() => recall('postgres', project, { sync: false, since: '2026-02-31' }, ctx), /Invalid date|calendar/i);
  await assert.rejects(() => recall('postgres', project, { sync: false, until: '2026-9-1' }, ctx), /Invalid date/i);

  const otherOnly = await recall('postgres', otherProject, { sync: false }, ctx);
  assert.ok(otherOnly.hits.every((h) => h.projectRoot === otherProject.dir));
});

test('getSessionTurns paginates, clips on turn boundaries and respects maxChars', async () => {
  const world = await buildWorld();
  const { project, ctx } = world;
  await syncProject(project, {}, ctx);

  const page = await getSessionTurns(TURNS.slice(0, 8), project, { sync: false }, ctx);
  assert.equal(page.total, 25);
  assert.equal(page.turns.length, 20);
  assert.equal(page.clipped, false);
  assert.equal(page.nextFrom, null);
  assert.match(page.text, /turns 0-19 of 25/);
  assert.match(page.text, /Turn 0 widget/);
  assert.doesNotMatch(page.text, /Turn 20 widget/);

  const second = await getSessionTurns(`claude-code:${TURNS}`, project, { sync: false, from: 20 }, ctx);
  assert.equal(second.turns.length, 5);
  assert.equal(second.turns[0].seq, 20);
  assert.match(second.text, /turns 20-24 of 25/);

  const clipped = await getSessionTurns(LONG, project, { sync: false, from: 0, to: 24 }, ctx);
  assert.equal(clipped.clipped, true);
  assert.ok(clipped.nextFrom > 0);
  assert.ok(clipped.turns.length < 25);
  assert.match(clipped.text, /more turn\(s\) in range not shown — read them with --from/);
  const lastShown = clipped.turns.at(-1).seq;
  assert.match(clipped.text, new RegExp(`turns 0-${lastShown} of 25`));

  const custom = await getSessionTurns(LONG, project, { sync: false, from: 0, to: 5, maxChars: 150 }, ctx);
  assert.equal(custom.clipped, true);
  assert.equal(custom.turns.length, 1, 'first turn always rendered even past budget');
  assert.equal(custom.nextFrom, 1);

  const direct = formatTurnsRange({ sessionId: TURNS, totalTurns: 2 }, [], {});
  assert.match(direct, /no turns in that range/);

  const main = await getSessionTurns(MAIN, project, { sync: false }, ctx);
  assert.match(main.text, /\[tool Bash\] node scripts\/backfill\.js/);
  assert.match(main.text, /\[interrupted\]/);
  const failed = await getSessionTurns(SKETCH, project, { sync: false, from: 3, to: 3 }, ctx);
  assert.match(failed.text, /\(failed\): Error: missing module foo/);
});

test('scanSession is literal, case-sensitive by default and caps on turn boundaries', async () => {
  const world = await buildWorld();
  const { project, ctx } = world;
  await syncProject(project, {}, ctx);

  const regex = await scanSession('a.*b', SCAN, project, { sync: false }, ctx);
  assert.equal(regex.hits.length, 1);
  assert.match(regex.hits[0].excerpt, /a\.\*b/);
  assert.match(regex.text, /scan "a\.\*b"/);

  const sensitive = await scanSession('needle case', SCAN, project, { sync: false }, ctx);
  assert.equal(sensitive.hits.length, 0);
  const insensitive = await scanSession('needle case', SCAN, project, { sync: false, ignoreCase: true }, ctx);
  assert.equal(insensitive.hits.length, 1);

  const boundary = await scanSession('boom', SCAN, project, { sync: false }, ctx);
  assert.equal(boundary.hits.length, 180);
  assert.equal(boundary.dropped, 90);
  assert.deepEqual(boundary.cut, { kind: 'resume', seq: 2 });
  assert.match(boundary.text, /resume:/);

  const crowded = await scanSession('bang', CROWD, project, { sync: false }, ctx);
  assert.equal(crowded.hits.length, 200);
  assert.equal(crowded.dropped, 50);
  assert.deepEqual(crowded.cut, { kind: 'crowded', seq: 0 });
  assert.match(crowded.text, /crowded:/);

  const toolHit = await scanSession('backfill.js', MAIN, project, { sync: false }, ctx);
  assert.ok(toolHit.hits.some((h) => h.channel === 'tool'));
  const errorHit = await scanSession('missing module', SKETCH, project, { sync: false }, ctx);
  assert.ok(errorHit.hits.some((h) => h.channel === 'tool'));
  assert.ok(errorHit.hits.some((h) => h.channel === 'reply'));
});

test('sketchSession keeps anchors, suppresses duplicate error loops and respects budgets', async () => {
  const world = await buildWorld();
  const { project, ctx } = world;
  await syncProject(project, {}, ctx);

  const sketch = await sketchSession(SKETCH, project, { sync: false }, ctx);
  assert.equal(sketch.eligible, 9);
  const reasonTags = new Set(sketch.items.flatMap((item) => item.reasons));
  for (const tag of ['opening', 'constraint', 'correction', 'closing']) {
    assert.ok(reasonTags.has(tag), `missing ${tag}`);
  }
  const errorSeq = sketch.items.filter((item) => [3, 4, 5].includes(item.seq));
  assert.ok(errorSeq.length <= 1, 'repeated failing loops collapse');
  assert.ok(sketch.items.some((item) => item.text.includes('BOM header')));
  assert.match(sketch.text, /a sketch samples: it shows what it selected/);
  const seqs = sketch.items.map((item) => item.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));

  const small = await sketchSession(SKETCH, project, { sync: false, units: 4 }, ctx);
  assert.ok(small.items.length <= 4);
  const capped = await sketchSession(SKETCH, project, { sync: false, maxChars: 900 }, ctx);
  assert.ok(capped.items.every((item) => item.text.length <= 240));
  assert.ok(capped.totalChars <= 900 + 240 * capped.items.length);
  const windowed = await sketchSession(SKETCH, project, { sync: false, from: 0, to: 3 }, ctx);
  assert.equal(windowed.eligible, 4);
  assert.ok(windowed.items.every((item) => item.seq <= 3));
  assert.match(windowed.text, /sketch 77777777/);
  const main = await sketchSession(MAIN, project, { sync: false }, ctx);
  assert.ok(main.items.length > 0);
});

test('listIndexedSessions and memoryStatus report counts, pagination and stale sessions', async () => {
  const world = await buildWorld();
  const { project, otherProject, projectDir, home, ctx } = world;
  await syncProject(project, {}, ctx);
  await syncProject(otherProject, {}, ctx);

  const listed = await listIndexedSessions(project, {}, ctx);
  assert.ok(listed.total >= 8);
  assert.equal(listed.offset, 0);
  assert.equal(listed.limit, 50);
  assert.ok(listed.rows.every((row) => row.projectRoot === project.dir));
  assert.ok(listed.rows[0].lastActivity >= listed.rows.at(-1).lastActivity);

  const page = await listIndexedSessions(project, { limit: 2, offset: 1 }, ctx);
  assert.equal(page.limit, 2);
  assert.equal(page.rows.length, 2);
  assert.equal(page.total, listed.total);

  const hermes = await listIndexedSessions(project, { agent: 'hermes' }, ctx);
  assert.equal(hermes.total, 1);
  const all = await listIndexedSessions(project, { all: true }, ctx);
  assert.ok(all.total > listed.total);
  const dated = await listIndexedSessions(project, { since: '2026-10-24', until: '2026-10-24' }, ctx);
  assert.ok(dated.total >= 2);
  await assert.rejects(
    () => listIndexedSessions(project, { since: '2026-02-31' }, ctx),
    /Invalid date|calendar/i,
  );

  const status = await memoryStatus(project, ctx);
  assert.equal(status.dbPath, memoryDbPath(ctx));
  assert.equal(status.exists, true);
  assert.ok(status.bytes > 0);
  assert.ok(status.sessions > 0);
  assert.ok(status.turns > 0);
  assert.ok(status.chunks > 0);
  assert.equal(status.projects, 2);
  assert.ok(status.byAgent['claude-code'].sessions > 0);
  assert.equal(status.byAgent.hermes.sessions, 1);
  assert.equal(status.stale, 0);
  assert.equal(status.unindexed, 0);

  const newId = 'aaaaaaaa-2222-4333-8444-555555555555';
  writeClaude(home, projectDir, newId, [
    userRec(newId, projectDir, at(26, 9, 0), 'brand new session'),
    assistantRec(newId, projectDir, at(26, 9, 1), 'new reply'),
  ]);
  const stale = await memoryStatus(project, ctx);
  assert.equal(stale.stale, 1);
  assert.equal(stale.unindexed, 1);
});

test('recall without sync on a missing database returns empty gracefully', async () => {
  const home = tempDir('copass-empty-home-');
  const projectDir = tempDir('copass-empty-proj-');
  writeTree(projectDir, { 'README.md': 'x' });
  const ctx = fixtureContext(home);
  const project = resolveProject(projectDir);
  const result = await recall('anything', project, { sync: false }, ctx);
  assert.deepEqual(result.hits, []);
  assert.equal(result.synced, null);
  assert.match(result.text, /^no results/);
  assert.equal((await listIndexedSessions(project, {}, ctx)).total, 0);
  const status = await memoryStatus(project, ctx);
  assert.equal(status.exists, false);
  assert.equal(status.bytes, 0);
  assert.equal(existsSync(status.dbPath), false);
  assert.equal(formatRecallHits([]).startsWith('no results\n'), true);
});

test('memory database refuses symlinked database files or directories', async () => {
  const home = tempDir('copass-sym-home-');
  const projectDir = tempDir('copass-sym-proj-');
  writeTree(projectDir, { 'README.md': 'x' });
  const copassHome = join(home, '.copass');
  mkdirSync(copassHome, { recursive: true });
  const target = join(home, 'target.sqlite');
  writeTree(home, { 'target.sqlite': 'not a db' });
  symlinkSync(target, join(copassHome, 'memory.sqlite'));

  const ctx = fixtureContext(home);
  const project = resolveProject(projectDir);
  await assert.rejects(() => syncProject(project, {}, ctx), /symlink/i);
  await assert.rejects(() => recall('x', project, { sync: false }, ctx), /symlink/i);
  await assert.rejects(() => listIndexedSessions(project, {}, ctx), /symlink/i);
  await assert.rejects(() => memoryStatus(project, ctx), /symlink/i);

  const home2 = tempDir('copass-sym-home2-');
  const realHome = tempDir('copass-sym-real-');
  mkdirSync(realHome, { recursive: true });
  symlinkSync(realHome, join(home2, '.copass'));
  const ctx2 = fixtureContext(home2);
  await assert.rejects(() => syncProject(project, {}, ctx2), /symlink/i);

  const validPath = join(home, 'valid.sqlite');
  const rw = await openReadWrite(validPath);
  assert.ok(rw);
  rw.close();
  const badPath = join(home, 'bad.sqlite');
  writeTree(home, { 'bad.sqlite': 'not a sqlite database at all' });
  assert.equal(await openReadWrite(badPath), null);
  assert.equal(await openReadWrite(join(home, 'missing-dir', 'nope.sqlite')), null);
});

test('recall ranks higher BM25 matches first, merges strict+broad tiers, sorts scores, and skips sync on empty queries', async () => {
  const home = tempDir('copass-rank-home-');
  const projectDir = tempDir('copass-rank-proj-');
  writeTree(projectDir, { 'README.md': 'ranking test' });
  const ctx = fixtureContext(home);
  const project = resolveProject(projectDir);

  // Empty/punctuation query must not create memory.sqlite or sync.
  const empty = await recall('??? !!!', project, { sync: true }, ctx);
  assert.deepEqual(empty.hits, []);
  assert.equal(empty.synced, null);
  assert.equal(existsSync(join(home, '.copass', 'memory.sqlite')), false);

  const claudeDir = join(home, '.claude', 'projects', claude.sanitize(projectDir));
  const sessionId = '44444444-4444-4444-8444-444444444444';
  const records = [
    rec(sessionId, projectDir, 'user', at(20, 10, 0), { message: { role: 'user', content: 'Why did we pick postgres?' } }),
    rec(sessionId, projectDir, 'assistant', at(20, 10, 1), { message: { role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'We pick postgres because postgres gives transactions, postgres indexing, and postgres durability.' }] } }),
    rec(sessionId, projectDir, 'user', at(20, 10, 2), { message: { role: 'user', content: 'Should we keep SQLite?' } }),
    rec(sessionId, projectDir, 'assistant', at(20, 10, 3), { message: { role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'No, we chose postgres instead of a huge unrelated essay about CSS layouts, fonts, animations, themes, buttons, modals, grids, spacing, and typography across twenty different screens and components.' }] } }),
    rec(sessionId, projectDir, 'user', at(20, 10, 4), { message: { role: 'user', content: 'Check logs' } }),
    rec(sessionId, projectDir, 'assistant', at(20, 10, 5), { message: { role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'Unrelated filler mention of database backups plus a quick passing reference to redis and caching.' }] } }),
  ];
  writeTree(claudeDir, { [`${sessionId}.jsonl`]: records });

  const res = await recall('pick postgres', project, { k: 5, sync: true }, ctx);
  assert.ok(res.hits.length >= 2, 'must merge strict and broad matches');
  assert.ok(res.hits[0].text.includes('pick postgres'), 'strict high-BM25 match must rank first');
  assert.ok(res.hits.some((h) => h.text.includes('chose postgres')), 'broad synonym turn must remain reachable');
  for (let i = 1; i < res.hits.length; i++) {
    assert.ok(res.hits[i - 1].score >= res.hits[i].score, 'final hits must be non-increasing in score');
  }
});
