import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import * as claude from '../agents/claude-code.js';
import { tempDir, writeTree } from './helpers.js';

const INDEX = fileURLToPath(new URL('../index.js', import.meta.url));

function copass(args) {
  const cwd = tempDir('copass-cli-cwd-');
  const home = tempDir('copass-cli-home-');
  return spawnSync(process.execPath, [INDEX, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: home,
    },
  });
}

test('--return without --to exits 2 with a usage message before session discovery', () => {
  const result = copass(['--return']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--return needs --to <agent>: the agent whose own session copass reopens\./);
});

test('--return --to codex --from codex exits 2 with a usage message', () => {
  const result = copass(['--return', '--to', 'codex', '--from', 'codex']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /work to hand over must come from another agent's session\./);
});

test('--help documents --return', () => {
  const result = copass(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--return/);
});

// ─── fixture world for memory/export CLI tests ───────────────────────────────

const MAIN = '11111111-2222-4333-8444-555555555555';
const OTHER = '77777777-2222-4333-8444-555555555555';
const at = (day, minute = 0, second = 0) => Date.UTC(2026, 9, day, 9, minute, second);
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

function toolRecords(id, cwd, ts, name, input) {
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
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: false, content: 'ok' }] },
  });
  return [call, result];
}

function claudeFile(projectDir, id) {
  return `.claude/projects/${claude.sanitize(projectDir)}/${id}.jsonl`;
}

function fixtureWorld() {
  const home = tempDir('copass-cli-home-');
  const copassHome = join(home, 'copass-data');
  const projectDir = join(tempDir('copass-cli-proj-'), 'app');
  const otherDir = join(tempDir('copass-cli-other-'), 'other');
  writeTree(projectDir, { 'README.md': 'x' });
  writeTree(otherDir, { 'README.md': 'x' });
  const cwd = projectDir;
  const records = [
    userRec(MAIN, cwd, at(20, 0, 0), 'Why did we pick postgres for the main store?'),
    assistantRec(MAIN, cwd, at(20, 0, 10), 'We pick postgres because the audit log needs transactions.'),
    userRec(MAIN, cwd, at(20, 1, 0), 'Now wire the migration script'),
    assistantRec(MAIN, cwd, at(20, 1, 10), 'Migration wired.'),
    ...toolRecords(MAIN, cwd, at(20, 2, 0), 'Bash', { command: 'node scripts/backfill.js' }),
    userRec(MAIN, cwd, at(20, 3, 0), 'Literal a.*b marker with Needle Case'),
    assistantRec(MAIN, cwd, at(20, 3, 10), 'Got it.'),
  ];
  writeTree(home, { [claudeFile(projectDir, MAIN)]: records });
  writeTree(home, {
    [claudeFile(otherDir, OTHER)]: [
      userRec(OTHER, otherDir, at(25, 0, 0), 'Decision in another project'),
      assistantRec(OTHER, otherDir, at(25, 0, 10), 'Other project done.'),
    ],
  });
  return { home, copassHome, projectDir, otherDir };
}

function runCopass(args, world, { cwd = world.projectDir } = {}) {
  return spawnSync(process.execPath, [INDEX, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: world.home,
      USERPROFILE: world.home,
      CLAUDE_CONFIG_DIR: join(world.home, '.claude'),
      COPASS_HOME: world.copassHome,
      NO_COLOR: '1',
    },
  });
}

test('index builds the memory index under COPASS_HOME', () => {
  const world = fixtureWorld();
  const result = runCopass(['index', '--json'], world);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.indexed, 1);
  assert.equal(parsed.failed, 0);
  assert.ok(existsSync(join(world.copassHome, 'memory.sqlite')));
});

test('recall supports normal, --oneline, --json and --channel', () => {
  const world = fixtureWorld();
  const normal = runCopass(['recall', 'postgres'], world);
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /postgres/);
  assert.match(normal.stdout, /score=/);

  const oneline = runCopass(['recall', 'postgres', '--oneline'], world);
  assert.equal(oneline.status, 0, oneline.stderr);
  assert.match(oneline.stdout, / \| /);
  assert.doesNotMatch(oneline.stdout, /↳/);

  const json = runCopass(['recall', 'postgres', '--json'], world);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.ok(Array.isArray(parsed.hits));
  assert.ok(parsed.hits.some((hit) => hit.text.includes('postgres')));

  const channel = runCopass(['recall', 'postgres', '--channel', 'user', '--json'], world);
  assert.equal(channel.status, 0, channel.stderr);
  const hits = JSON.parse(channel.stdout).hits;
  assert.ok(hits.length > 0);
  assert.ok(hits.every((hit) => hit.channel === 'prompt'));
});

test('get returns a turn range and rejects invalid seq options with exit 2', () => {
  const world = fixtureWorld();
  const result = runCopass(['get', MAIN, '--from', '0', '--to', '0'], world);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /#0 /);
  assert.match(result.stdout, /turns 0-0 of 3/);
  assert.doesNotMatch(result.stdout, /#1 /);

  const json = runCopass(['get', MAIN, '--from', '0', '--to', '0', '--json'], world);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).turns[0].seq, 0);

  const bad = runCopass(['get', MAIN, '--from', 'abc'], world);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /non-negative integer/);
});

test('scan searches literally and honours -i', () => {
  const world = fixtureWorld();
  const literal = runCopass(['scan', 'Literal a.*b marker', MAIN], world);
  assert.equal(literal.status, 0, literal.stderr);
  assert.match(literal.stdout, /1 hit\(s\)/);
  assert.match(literal.stdout, /Literal a\.\*b marker/);

  const sensitive = runCopass(['scan', 'needle case', MAIN], world);
  assert.equal(sensitive.status, 0, sensitive.stderr);
  assert.match(sensitive.stdout, /0 hit\(s\)/);

  const insensitive = runCopass(['scan', 'needle case', MAIN, '-i'], world);
  assert.equal(insensitive.status, 0, insensitive.stderr);
  assert.match(insensitive.stdout, /1 hit\(s\)/);
  assert.match(insensitive.stdout, /Needle Case/);
});

test('sketch respects --units', () => {
  const world = fixtureWorld();
  const result = runCopass(['sketch', MAIN, '--units', '3'], world);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^sketch /);
  const seqLines = result.stdout.split('\n').filter((line) => line.startsWith('seq'));
  assert.ok(seqLines.length > 0 && seqLines.length <= 3);
  assert.match(result.stdout, /a sketch samples/);
});

test('sessions lists candidates, indexed filters and --all', () => {
  const world = fixtureWorld();
  const candidates = runCopass(['sessions', '--json'], world);
  assert.equal(candidates.status, 0, candidates.stderr);
  const rows = JSON.parse(candidates.stdout);
  assert.ok(rows.some((row) => row.id === MAIN));
  assert.ok(!rows.some((row) => row.id === OTHER));

  const indexed = runCopass(['index'], world);
  assert.equal(indexed.status, 0, indexed.stderr);
  const otherIndex = runCopass(['index', '--dir', world.otherDir], world);
  assert.equal(otherIndex.status, 0, otherIndex.stderr);

  const dated = runCopass(['sessions', '--json', '--since', '2026-10-20', '--until', '2026-10-20'], world);
  assert.equal(dated.status, 0, dated.stderr);
  const datedRows = JSON.parse(dated.stdout);
  assert.ok(datedRows.some((row) => row.sessionId === MAIN));
  assert.ok(!datedRows.some((row) => row.sessionId === OTHER));

  const all = runCopass(['sessions', '--json', '--all'], world);
  assert.equal(all.status, 0, all.stderr);
  const allRows = JSON.parse(all.stdout);
  assert.ok(allRows.some((row) => row.sessionId === MAIN));
  assert.ok(allRows.some((row) => row.sessionId === OTHER));

  const plain = runCopass(['sessions'], world);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Claude Code/);

  const paged = runCopass(['sessions', '--all', '--limit', '1'], world);
  assert.equal(paged.status, 0, paged.stderr);
  assert.match(paged.stdout, /Showing 1-1 of \d+ \(continue with --offset 1\)/);
});

test('status reports index health as JSON and plain text', () => {
  const world = fixtureWorld();
  const indexed = runCopass(['index'], world);
  assert.equal(indexed.status, 0, indexed.stderr);
  const result = runCopass(['status', '--json'], world);
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.dbPath, join(world.copassHome, 'memory.sqlite'));
  assert.equal(status.exists, true);
  assert.ok(status.sessions >= 1);
  assert.ok(status.byAgent['claude-code'].sessions >= 1);
  assert.equal(status.stale, 0);

  const plain = runCopass(['status'], world);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /copass memory/);
  assert.match(plain.stdout, /claude-code/);
});

test('export writes atif, funes and md files and rejects a missing out-dir', () => {
  const world = fixtureWorld();

  const atifDir = join(world.home, 'out', 'atif');
  const atif = runCopass(['export', atifDir, '--format', 'atif'], world);
  assert.equal(atif.status, 0, atif.stderr);
  const atifFile = join(atifDir, `claude-code--${MAIN}.json`);
  assert.ok(existsSync(atifFile));
  assert.equal(JSON.parse(readFileSync(atifFile, 'utf8')).schema_version, 'ATIF-v1.7');

  const funesDir = join(world.home, 'out', 'funes');
  const funes = runCopass(['export', funesDir, '--format', 'funes'], world);
  assert.equal(funes.status, 0, funes.stderr);
  const funesText = readFileSync(join(funesDir, `claude-code--${MAIN}.funes.jsonl`), 'utf8');
  assert.equal(JSON.parse(funesText.split('\n')[0]).format, 1);

  const mdDir = join(world.home, 'out', 'md');
  const md = runCopass(['export', mdDir, '--format', 'md'], world);
  assert.equal(md.status, 0, md.stderr);
  assert.match(readFileSync(join(mdDir, `claude-code--${MAIN}.md`), 'utf8'), /^# Claude Code session /);

  const missing = runCopass(['export'], world);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /out-dir|output directory/i);
});
