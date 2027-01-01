import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import * as claude from '../agents/claude-code.js';
import { assemble } from '../lib/assemble.js';
import {
  encodeFilename,
  exportSessions,
  safeToolId,
  toAtifTrajectory,
  toFunesJsonl,
  toRfc3339Utc,
} from '../lib/export.js';
import { syncProject } from '../lib/memory.js';
import { resolveProject } from '../lib/project.js';
import { openReadWrite } from '../lib/sqlite.js';
import { fixtureContext, tempDir, writeTree } from './helpers.js';

const ID = '11111111-2222-4333-8444-555555555555';
const OTHER = '77777777-2222-4333-8444-555555555555';
const EMPTY = '99999999-2222-4333-8444-555555555555';
const HERMES = 'hermes-session-1';
const T0 = Date.UTC(2026, 9, 25, 9, 0);
const MIN = 60_000;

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
    insert.run(id, 'assistant', reply, null, null, null, (ts + MIN) / 1000, null, null);
  } finally {
    db.close();
  }
}

function sampleSession() {
  const meta = {
    agent: 'claude-code',
    sessionId: 'agent:abc:123',
    cwd: '/proj/app',
    branch: 'main',
    model: 'claude-sonnet-4',
    lastActivity: T0 + 6 * MIN,
  };
  return assemble(meta, [
    { kind: 'prompt', text: 'Fix the parser', ts: T0 },
    { kind: 'reply', text: 'Working on it.', ts: T0 + MIN },
    { kind: 'tool', tool: 'Bash', action: 'command', target: 'npm test', ok: false, exit: 1, error: '1 failing', ts: T0 + 2 * MIN },
    { kind: 'tool', tool: 'Read', action: 'read', target: 'parser.js', ok: true, ts: T0 + 2 * MIN + 1 },
    { kind: 'compaction', summary: 'Summary: parsed the parser', trigger: 'auto', ts: T0 + 3 * MIN },
    { kind: 'prompt', text: 'Now add tests', ts: T0 + 4 * MIN },
    { kind: 'reply', text: 'Done.', ts: T0 + 5 * MIN },
    { kind: 'stop', reason: 'quota', message: 'limit reached', ts: T0 + 6 * MIN },
  ]);
}

function emptySession() {
  return assemble({ agent: 'x', sessionId: 'empty', lastActivity: T0 }, []);
}

async function buildWorld() {
  const home = tempDir('copass-exp-home-');
  const projectDir = join(tempDir('copass-exp-proj-'), 'app');
  writeTree(projectDir, { 'README.md': 'x' });
  const secret = `sk-ant-api03-${'abcdefghijklmnopqrstuvwxyz012345'}`;
  writeClaude(home, projectDir, ID, [
    userRec(ID, projectDir, T0 - 5 * MIN, `Fix parser with key ${secret}`),
    assistantRec(ID, projectDir, T0 - 4 * MIN, 'Working on the parser.'),
    ...toolRecords(ID, projectDir, T0 - 3 * MIN, 'Bash', { command: 'npm test' }, false, '1 test failed'),
    assistantRec(ID, projectDir, T0 - 2 * MIN, 'Parser fixed.'),
    { type: 'custom-title', customTitle: `Secret title ${secret}`, sessionId: ID },
  ]);
  writeClaude(home, projectDir, OTHER, [
    userRec(OTHER, projectDir, T0 + 5 * 24 * 60 * MIN, 'Later task'),
    assistantRec(OTHER, projectDir, T0 + 5 * 24 * 60 * MIN + MIN, 'Later done.'),
  ]);
  writeClaude(home, projectDir, EMPTY, [
    userRec(EMPTY, projectDir, T0 - 24 * 60 * MIN, '<system-reminder>only harness noise</system-reminder>'),
  ]);
  await writeHermes(home, projectDir, HERMES, 'Hermes postgres pooling', 'Hermes confirms.', T0 - 4 * 24 * 60 * MIN);
  const ctx = fixtureContext(home);
  const project = resolveProject(projectDir);
  return { home, projectDir, secret, ctx, project };
}

test('encodeFilename percent-encodes Windows-forbidden and control characters', () => {
  assert.equal(
    encodeFilename('a%b<c>d:e"f/g\\h|i?j*k'),
    'a%25b%3Cc%3Ed%3Ae%22f%2Fg%5Ch%7Ci%3Fj%2Ak',
  );
  assert.equal(encodeFilename('a\x00b\x1fc\t'), 'a%00b%1Fc%09');
  assert.equal(encodeFilename(''), 'session');
  assert.equal(encodeFilename(undefined), 'session');
  assert.equal(encodeFilename('normal-id_1.2'), 'normal-id_1.2');
});

test('toRfc3339Utc accepts ms and seconds and falls back to the epoch', () => {
  const ms = Date.UTC(2026, 9, 25, 9, 2, 3);
  assert.equal(toRfc3339Utc(ms), '2026-10-25T09:02:03Z');
  assert.equal(toRfc3339Utc(ms / 1000), '2026-10-25T09:02:03Z');
  assert.equal(toRfc3339Utc(0), '1970-01-01T00:00:00Z');
  assert.equal(toRfc3339Utc(undefined), '1970-01-01T00:00:00Z');
  assert.equal(toRfc3339Utc(null), '1970-01-01T00:00:00Z');
  assert.equal(toRfc3339Utc('nope'), '1970-01-01T00:00:00Z');
  assert.equal(toRfc3339Utc(NaN), '1970-01-01T00:00:00Z');
});

test('safeToolId is deterministic and call-numbered', () => {
  assert.equal(safeToolId('tool', 0), 'call_0');
  assert.equal(safeToolId('other', 42), 'call_42');
  assert.equal(safeToolId('a', 7), safeToolId('b', 7));
});

test('toAtifTrajectory emits ATIF v1.7 steps, tool pairing and system events', () => {
  const session = sampleSession();
  const traj = toAtifTrajectory(session);
  assert.equal(traj.schema_version, 'ATIF-v1.7');
  assert.equal(traj.session_id, 'agent:abc:123');
  assert.deepEqual(traj.agent, {
    name: 'claude-code',
    version: 'unknown',
    model_name: 'claude-sonnet-4',
  });
  assert.deepEqual(traj.extra, { adapter: 'copass', cwd: '/proj/app', branch: 'main' });
  assert.deepEqual(traj.steps.map((s) => s.step_id), [1, 2, 3, 4, 5, 6]);

  const [user1, agent1, user2, agent2, compact, stop] = traj.steps;
  assert.equal(user1.source, 'user');
  assert.equal(user1.message, 'Fix the parser');
  assert.equal(user1.timestamp, '2026-10-25T09:00:00Z');
  assert.equal(agent1.source, 'agent');
  assert.equal(agent1.message, 'Working on it.');
  assert.equal(agent1.model_name, 'claude-sonnet-4');
  assert.equal(agent1.tool_calls.length, 2);
  assert.deepEqual(agent1.tool_calls[0].arguments, { target: 'npm test', action: 'command' });
  const [failed, ok] = agent1.observation.results;
  assert.equal(failed.source_call_id, agent1.tool_calls[0].tool_call_id);
  assert.equal(failed.content, '1 failing');
  assert.deepEqual(failed.extra, { is_error: true, exit_code: 1 });
  assert.equal(ok.source_call_id, agent1.tool_calls[1].tool_call_id);
  assert.deepEqual(ok.extra, { is_error: false });

  assert.equal(user2.source, 'user');
  assert.equal(user2.message, 'Now add tests');
  assert.equal(agent2.source, 'agent');
  assert.equal(agent2.message, 'Done.');
  assert.equal(agent2.tool_calls, undefined);
  assert.equal(compact.source, 'system');
  assert.match(compact.message, /Summary: parsed the parser/);
  assert.equal(stop.source, 'system');
  assert.match(stop.message, /quota/);
  assert.match(stop.message, /limit reached/);
  assert.equal(toAtifTrajectory(emptySession()), null);
});

test('toFunesJsonl emits v1 JSONL with dense seq, safe ids and role blocks', () => {
  const lines = toFunesJsonl(sampleSession()).split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 6);
  assert.deepEqual(lines.map((l) => l.seq), [0, 1, 2, 3, 4, 5]);
  for (const line of lines) {
    assert.equal(line.format, 1);
    assert.equal(line.session_id, 'agent-abc-123');
    assert.equal(line.harness, 'claude-code');
    assert.equal(line.cwd, '/proj/app');
    assert.match(line.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(!line.session_id.includes(':'));
    assert.ok(!line.turn_uuid.includes(':'));
  }
  assert.equal(lines[0].role, 'user');
  assert.deepEqual(lines[0].blocks, [{ block_type: 'text', text: 'Fix the parser' }]);
  assert.equal(lines[0].model, undefined);

  assert.equal(lines[1].role, 'assistant');
  assert.equal(lines[1].model, 'claude-sonnet-4');
  assert.equal(lines[1].blocks[0].text, 'Working on it.');
  const toolUse = lines[1].blocks.find((b) => b.block_type === 'tool_use');
  assert.equal(toolUse.tool_name, 'Bash');
  assert.deepEqual(JSON.parse(toolUse.text), { target: 'npm test', action: 'command' });

  assert.equal(lines[2].role, 'tool');
  assert.equal(lines[2].model, undefined);
  const toolResult = lines[2].blocks[0];
  assert.equal(toolResult.block_type, 'tool_result');
  assert.equal(toolResult.tool_use_id, toolUse.tool_use_id);
  assert.equal(toolResult.tool_name, 'Bash');
  assert.equal(toolResult.text, '1 failing');
  assert.equal(toolResult.is_error, true);

  const secondUse = lines[1].blocks.filter((b) => b.block_type === 'tool_use')[1];
  assert.equal(lines[3].blocks[0].tool_use_id, secondUse.tool_use_id);
  assert.equal(lines[3].blocks[0].is_error, false);
  assert.equal(lines[4].role, 'user');
  assert.equal(lines[5].role, 'assistant');
  assert.equal(toFunesJsonl(emptySession()), '');

  const weird = assemble(
    { agent: 'Claude Code!', sessionId: 'a:b', model: 'm', lastActivity: T0 },
    [
      { kind: 'prompt', text: 'hello', ts: T0 },
      { kind: 'reply', text: 'hi', ts: T0 + MIN },
    ],
  );
  const weirdLines = toFunesJsonl(weird).split('\n').map((line) => JSON.parse(line));
  assert.equal(weirdLines[0].harness, 'claude-code-');
  assert.match(weirdLines[0].harness, /^[a-z0-9_-]+$/);
  assert.equal(weirdLines[0].session_id, 'a-b');
  assert.equal(weirdLines[1].model, 'm');
});

test('exportSessions writes redacted atif files and skips empty sessions', async () => {
  const world = await buildWorld();
  const outDir = join(tempDir('copass-exp-out-'), 'nested', 'exports');
  const res = await exportSessions(outDir, world.project, {}, world.ctx);
  assert.equal(res.format, 'atif');
  assert.equal(res.outDir, outDir);
  assert.equal(res.written, 3);
  assert.equal(res.skipped, 1);
  assert.deepEqual(res.errors, []);
  assert.equal(res.files.length, 3);

  const file = join(outDir, `claude-code--${ID}.json`);
  assert.ok(existsSync(file));
  assert.ok(res.files.includes(file));
  const text = readFileSync(file, 'utf8');
  assert.ok(!text.includes(world.secret));
  assert.ok(text.includes('[redacted:'));
  const doc = JSON.parse(text);
  assert.equal(doc.schema_version, 'ATIF-v1.7');
  assert.equal(doc.session_id, ID);
  assert.ok(doc.steps.some((s) => s.source === 'user'));
  assert.ok(doc.steps.some((s) => s.source === 'agent'));
  const toolStep = doc.steps.find((s) => s.tool_calls);
  assert.equal(toolStep.observation.results[0].extra.is_error, true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(lstatSync(file).isFile(), true);
});

test('exportSessions honours --no-redact', async () => {
  const world = await buildWorld();
  const outDir = tempDir('copass-exp-raw-');
  const res = await exportSessions(outDir, world.project, { session: ID, redact: false }, world.ctx);
  assert.equal(res.written, 1);
  const text = readFileSync(join(outDir, `claude-code--${ID}.json`), 'utf8');
  assert.ok(text.includes(world.secret));
  assert.ok(!text.includes('[redacted:'));
});

test('exportSessions writes funes JSONL and filters by from, session, since and until', async () => {
  const world = await buildWorld();
  const outDir = tempDir('copass-exp-funes-');
  const res = await exportSessions(
    outDir,
    world.project,
    { format: 'funes', from: 'claude-code', session: ID.slice(0, 8), since: '2026-10-25', until: '2026-10-25' },
    world.ctx,
  );
  assert.equal(res.format, 'funes');
  assert.equal(res.written, 1);
  assert.equal(res.skipped, 0);
  const file = join(outDir, `claude-code--${ID}.funes.jsonl`);
  assert.ok(existsSync(file));
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(lines.length > 0);
  assert.deepEqual(lines.map((l) => l.seq), lines.map((_, i) => i));
  assert.ok(lines.every((l) => l.format === 1 && !l.session_id.includes(':') && !l.turn_uuid.includes(':')));
  assert.ok(lines.some((l) => l.role === 'assistant'));
  assert.ok(lines.some((l) => l.role === 'tool'));

  const hermesOut = tempDir('copass-exp-hermes-');
  const hermesRes = await exportSessions(hermesOut, world.project, { from: 'hermes', format: 'funes' }, world.ctx);
  assert.equal(hermesRes.written, 1);
  assert.ok(existsSync(join(hermesOut, `hermes--${HERMES}.funes.jsonl`)));
});

test('exportSessions writes Markdown transcripts with redacted text', async () => {
  const world = await buildWorld();
  const outDir = tempDir('copass-exp-md-');
  const res = await exportSessions(outDir, world.project, { format: 'md', session: ID }, world.ctx);
  assert.equal(res.written, 1);
  const file = join(outDir, `claude-code--${ID}.md`);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^# Claude Code session /);
  assert.match(text, /Fix parser/);
  assert.ok(!text.includes(world.secret));
});

test('exportSessions --all rebuilds indexed turns from memory.sqlite', async () => {
  const world = await buildWorld();
  await syncProject(world.project, {}, world.ctx);
  const outDir = tempDir('copass-exp-all-');
  const res = await exportSessions(outDir, world.project, { all: true, from: 'claude-code' }, world.ctx);
  assert.equal(res.format, 'atif');
  assert.equal(res.written, 2);
  const file = join(outDir, `claude-code--${ID}.json`);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(doc.schema_version, 'ATIF-v1.7');
  assert.ok(doc.steps.some((s) => s.message.includes('Fix parser')));
  assert.ok(!readFileSync(file, 'utf8').includes(world.secret));
});

test('exportSessions refuses symlinks, invalid formats and invalid dates', async () => {
  const world = await buildWorld();
  const parent = tempDir('copass-exp-link-');
  const target = tempDir('copass-exp-target-');
  const link = join(parent, 'out');
  symlinkSync(target, link);
  await assert.rejects(() => exportSessions(link, world.project, {}, world.ctx), /symlink/i);
  await assert.rejects(() => exportSessions(tempDir('copass-exp-bad-'), world.project, { format: 'xml' }, world.ctx), /Unknown export format/);
  await assert.rejects(() => exportSessions(tempDir('copass-exp-date-'), world.project, { since: '2026-02-31' }, world.ctx), /Invalid date|calendar/i);
});
