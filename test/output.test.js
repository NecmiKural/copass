import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { ADAPTERS, adapterByName } from '../agents/index.js';
import { assemble } from '../lib/assemble.js';
import {
  SESSION_ID,
  canResume,
  handoverPaths,
  parseHandoverMark,
  pointerPrompt,
  prepareStore,
  resumeAgent,
  writeHandover,
} from '../lib/output.js';
import { renderHandover } from '../lib/render.js';
import { resolveSkillCommand } from '../lib/skill.js';
import { tempDir } from './helpers.js';

test('writes owner-only files and a .gitignore, keeps the newest ten', () => {
  const project = tempDir('copass-out-');
  for (let i = 0; i < 12; i++) writeHandover(handoverPaths(project, Date.UTC(2026, 0, 1, 0, i)), `h${i}`, `t${i}`);
  const dir = join(project, '.copass');
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8').trim().split('\n').at(-1), '*');
  assert.equal(readFileSync(join(dir, 'latest.md'), 'utf8'), 'h11');
  assert.ok(!existsSync(join(dir, 'handover-2026-01-01T00-00-00.md')), 'oldest pruned');
  assert.ok(existsSync(join(dir, 'handover-2026-01-01T00-11-00.md')));
});

test('writes owner-only files', { skip: process.platform === 'win32' && 'Windows has no POSIX permission bits: writeFileSync mode is ignored apart from read-only and stat reports 0o666' }, () => {
  const project = tempDir('copass-out-');
  for (let i = 0; i < 12; i++) writeHandover(handoverPaths(project, Date.UTC(2026, 0, 1, 0, i)), `h${i}`, `t${i}`);
  const dir = join(project, '.copass');
  assert.equal(statSync(join(dir, 'latest.md')).mode & 0o777, 0o600);
});

test('refuses a .copass symlink and never writes through a planted file symlink', () => {
  const victim = tempDir('copass-victim-');
  writeFileSync(join(victim, 'precious.txt'), 'keep me');

  const linkedStore = tempDir('copass-repo-');
  symlinkSync(victim, join(linkedStore, '.copass'));
  assert.throws(() => prepareStore(handoverPaths(linkedStore, Date.now())), /symlink/);

  const plantedFile = tempDir('copass-repo-');
  mkdirSync(join(plantedFile, '.copass'));
  symlinkSync(join(victim, 'precious.txt'), join(plantedFile, '.copass', 'latest.md'));
  writeHandover(handoverPaths(plantedFile, Date.now()), 'hand-over', 'transcript');
  assert.equal(readFileSync(join(victim, 'precious.txt'), 'utf8'), 'keep me');
  assert.ok(!lstatSync(join(plantedFile, '.copass', 'latest.md')).isSymbolicLink());
});

test('every adapter honours the contract', () => {
  const names = new Set();
  for (const a of ADAPTERS) {
    assert.match(a.name, /^[a-z][a-z0-9-]*$/);
    assert.ok(!names.has(a.name), `duplicate adapter name ${a.name}`);
    names.add(a.name);
    assert.equal(typeof a.label, 'string');
    for (const fn of ['findSessions', 'loadSession', 'launch']) assert.equal(typeof a[fn], 'function', `${a.name}.${fn}`);
    const launch = a.launch('hello');
    assert.ok(launch === null || (Array.isArray(launch) && typeof launch[0] === 'string' && Array.isArray(launch[1])), `${a.name}.launch`);
    if (typeof a.resumeLaunch === 'function') {
      const resume = a.resumeLaunch('00000000-0000-4000-8000-000000000000', 'hello', {});
      assert.ok(
        resume === null || (Array.isArray(resume) && typeof resume[0] === 'string' && Array.isArray(resume[1])),
        `${a.name}.resumeLaunch`,
      );
    }
  }
});

const SAMPLE_ID = '019a1b2c-3d4e-7f00-8a9b-0c1d2e3f4a5b';
const OTHER_ID = 'c1d2e3f4-0000-4000-8000-000000000001';

test('pointerPrompt marks the handed-over session and parseHandoverMark reads it back', () => {
  const source = { agent: 'codex', sessionId: SAMPLE_ID };
  assert.ok(SESSION_ID.test(SAMPLE_ID));
  for (const resume of [false, true]) {
    const prompt = pointerPrompt(source, { resume });
    assert.ok(prompt.startsWith(`[copass: codex session ${SAMPLE_ID}] `));
    assert.ok(!/[\r\n]/.test(prompt));
    assert.notEqual(prompt[0], '-');
    assert.deepEqual(parseHandoverMark(prompt), { agent: 'codex', sessionId: SAMPLE_ID });
  }
});

test('pointerPrompt without a valid source carries no marker and never starts with -', () => {
  const plain = pointerPrompt();
  assert.ok(!plain.startsWith('[copass:'));
  assert.notEqual(plain[0], '-');
  assert.ok(!/[\r\n]/.test(plain));
  for (const sessionId of ['-rf', 'a b', '']) {
    const prompt = pointerPrompt({ agent: 'codex', sessionId });
    assert.ok(!prompt.startsWith('[copass:'), sessionId);
    assert.notEqual(prompt[0], '-');
    assert.ok(!/[\r\n]/.test(prompt));
  }
  assert.notEqual(pointerPrompt({ agent: 'Codex', sessionId: SAMPLE_ID })[0], '[');
});

test('parseHandoverMark finds the session of a rendered hand-over', () => {
  const now = Date.UTC(2026, 5, 1, 12, 28);
  const session = assemble(
    { agent: 'codex', sessionId: SAMPLE_ID, lastActivity: now },
    [
      { kind: 'prompt', text: 'fix the tests', ts: now - 2000 },
      { kind: 'reply', text: 'Done.', final: true, ts: now - 1000 },
    ],
  );
  const doc = renderHandover(session, null, { label: 'Codex', projectDir: tempDir('copass-mark-'), now });
  assert.deepEqual(parseHandoverMark(`Here is the hand-over I got:\n${doc}`), { agent: null, sessionId: SAMPLE_ID });
});

test('parseHandoverMark ignores a marker that is not leading and any tag after the first', () => {
  assert.equal(parseHandoverMark(`quoted earlier: [copass: codex session ${SAMPLE_ID}] continue`), null);
  assert.equal(parseHandoverMark('no marks here'), null);
  const first = `<handover-aaaaaaaa version="2" session="${SAMPLE_ID}">\nbody\n</handover-aaaaaaaa>`;
  const second = `<handover-bbbbbbbb version="2" session="${OTHER_ID}">\nbody\n</handover-bbbbbbbb>`;
  assert.deepEqual(parseHandoverMark(`${first}\n${second}`), { agent: null, sessionId: SAMPLE_ID });
  const noSession = '<handover-cccccccc version="2">\nno session attribute';
  assert.equal(parseHandoverMark(`${noSession}\n${second}`), null);
  const badSession = '<handover-dddddddd version="2" session="a b">\nbad id';
  assert.equal(parseHandoverMark(`${badSession}\n${second}`), null);
});

test('resumeLaunch argv for claude-code, codex and opencode, and canResume', () => {
  const prompt = 'hello';
  assert.deepEqual(adapterByName('claude-code').resumeLaunch(SAMPLE_ID, prompt), ['claude', ['--resume', SAMPLE_ID, prompt]]);
  assert.deepEqual(adapterByName('codex').resumeLaunch(SAMPLE_ID, prompt), ['codex', ['resume', SAMPLE_ID, prompt]]);
  assert.deepEqual(adapterByName('opencode').resumeLaunch(SAMPLE_ID, prompt), [
    'opencode',
    ['--session', SAMPLE_ID, '--prompt', prompt],
  ]);
  for (const name of ['claude-code', 'codex', 'opencode']) assert.equal(canResume(adapterByName(name), {}), true, name);
  assert.equal(canResume(adapterByName('aider'), {}), false);
});

test('resumeAgent refuses an unusable session id without calling the adapter', () => {
  let called = 0;
  const stub = {
    resumeLaunch: () => {
      called++;
      return ['agent', ['--resume']];
    },
  };
  const project = tempDir('copass-out-');
  for (const id of ['-x', 'a b', '']) {
    const result = resumeAgent(stub, id, project, undefined, undefined);
    assert.ok('error' in result, id);
  }
  assert.equal(called, 0);
});

test('resolveSkillCommand handles global bin, npx, and direct script paths', () => {
  assert.equal(resolveSkillCommand({ argv1: '/usr/local/bin/copass' }), 'copass');
  assert.equal(
    resolveSkillCommand({ argv1: '/usr/local/bin/copass', env: { npm_command: 'exec' } }),
    'npx -y @necmikural/copass',
  );
  assert.equal(
    resolveSkillCommand({ argv1: '/home/u/.npm/_npx/123/node_modules/.bin/copass' }),
    'npx -y @necmikural/copass',
  );
  assert.equal(resolveSkillCommand({ argv1: '/repo/index.js', root: '/repo' }), `node "${join('/repo', 'index.js')}"`);
});
