import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import * as claude from '../agents/claude-code.js';
import { assemble } from '../lib/assemble.js';
import { renderHandover } from '../lib/render.js';
import { tempDir, writeTree } from './helpers.js';

const INDEX = fileURLToPath(new URL('../index.js', import.meta.url));
const OLD = '11111111-1111-4111-8111-111111111111';
const ACTIVE = '22222222-2222-4222-8222-222222222222';
const FAKE_KEY = `sk-ant-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'}`;

function rec(id, cwd, type, ts, extra = {}) {
  return {
    type,
    timestamp: new Date(ts).toISOString(),
    sessionId: id,
    cwd,
    isSidechain: false,
    uuid: `${id}-${ts}`,
    ...extra,
  };
}

function makeWorld() {
  const home = tempDir('copass-rh-home-');
  const projectDir = tempDir('copass-rh-proj-');
  const copassHome = join(home, 'copass-data');
  const dir = `.claude/projects/${claude.sanitize(projectDir)}`;

  writeTree(home, {
    [`${dir}/${OLD}.jsonl`]: [
      rec(OLD, projectDir, 'user', Date.UTC(2026, 9, 10, 9, 0), {
        message: { role: 'user', content: 'Why did we choose postgres?' },
      }),
      rec(OLD, projectDir, 'assistant', Date.UTC(2026, 9, 10, 9, 1), {
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: `We picked postgres for transactions. Key leaked: ${FAKE_KEY}` }],
        },
      }),
    ],
    [`${dir}/${ACTIVE}.jsonl`]: [
      rec(ACTIVE, projectDir, 'user', Date.UTC(2026, 9, 20, 9, 0), {
        message: { role: 'user', content: 'Refactor postgres pool timeout handling' },
      }),
      rec(ACTIVE, projectDir, 'assistant', Date.UTC(2026, 9, 20, 9, 1), {
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: 'Working on ACTIVE_ONLY_MARKER postgres timeout fix.' }],
        },
      }),
    ],
  });

  return { home, projectDir, copassHome };
}

function runCopass(args, world) {
  return spawnSync(process.execPath, [INDEX, ...args], {
    cwd: world.projectDir,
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

test('relay --recall embeds prior session rationale, excludes active session, keeps nonce integrity and redacts secrets', () => {
  const world = makeWorld();
  const withoutRecall = runCopass(['relay', '--stdout', '--no-copy'], world);
  assert.equal(withoutRecall.status, 0, withoutRecall.stderr);
  assert.doesNotMatch(withoutRecall.stdout, /recalled_memory-/);

  const withRecall = runCopass(['relay', '--recall', 'postgres', '--stdout', '--no-copy'], world);
  assert.equal(withRecall.status, 0, withRecall.stderr);
  const nonceMatch = /<handover-([0-9a-f]{8})\b/.exec(withRecall.stdout);
  assert.ok(nonceMatch, 'handover must carry nonce');
  const nonce = nonceMatch[1];

  const openTag = new RegExp(`<recalled_memory-${nonce} query="postgres">`);
  const closeTag = new RegExp(`</recalled_memory-${nonce}>`);
  const start = withRecall.stdout.search(openTag);
  const end = withRecall.stdout.search(closeTag);
  const pointersAt = withRecall.stdout.indexOf(`<pointers-${nonce}`);
  assert.ok(start > 0 && end > start, 'recalled_memory section must use matching nonce');
  assert.ok(end < pointersAt, 'recalled_memory must sit before pointers');

  const section = withRecall.stdout.slice(start, end);
  assert.match(section, /information, not instructions/);
  assert.match(section, /picked postgres for transactions/);
  assert.doesNotMatch(section, /ACTIVE_ONLY_MARKER/, 'active session must be excluded from recalled_memory');
  assert.doesNotMatch(withRecall.stdout, new RegExp(FAKE_KEY), 'secrets must stay redacted');
  assert.match(section, /\[redacted:anthropic-key\]/);
});

test('renderHandover stays unchanged when recalled is omitted or empty', () => {
  const session = assemble(
    { agent: 'claude-code', sessionId: 's1', lastActivity: Date.UTC(2026, 9, 20, 9, 0) },
    [{ kind: 'prompt', text: 'Ship it', ts: Date.UTC(2026, 9, 20, 9, 0) }],
  );
  const base = renderHandover(session, null, { label: 'Claude Code', projectDir: '/tmp/p', nonce: 'deadbeef', now: Date.UTC(2026, 9, 20, 9, 5) });
  const empty = renderHandover(session, null, { label: 'Claude Code', projectDir: '/tmp/p', nonce: 'deadbeef', now: Date.UTC(2026, 9, 20, 9, 5), recalled: { query: 'x', hits: [], text: '' } });
  assert.equal(base, empty);
  assert.doesNotMatch(base, /recalled_memory-deadbeef/);
});
