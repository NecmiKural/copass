import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { tempDir } from './helpers.js';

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
