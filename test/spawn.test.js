import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import * as codex from '../agents/codex.js';
import { launchAgent, pointerPrompt, resumeAgent } from '../lib/output.js';
import { escapeCmdArgument, escapeCmdCommand, prepareSpawn, resolveWindowsCommand } from '../lib/spawn.js';
import { fixtureContext, tempDir } from './helpers.js';

const setFile = (paths) => {
  const files = new Set(paths);
  return (path) => files.has(path);
};

test('resolveWindowsCommand finds a bare name in the second PATH directory', () => {
  const isFile = setFile(['C:\\tools\\b\\codex.cmd']);
  const env = { Path: 'C:\\tools\\a;C:\\tools\\b' };
  assert.equal(resolveWindowsCommand('codex', env, isFile), 'C:\\tools\\b\\codex.cmd');
});

test('resolveWindowsCommand uses PATHEXT order within a directory and directory order across directories', () => {
  const both = setFile(['C:\\tools\\codex.exe', 'C:\\tools\\codex.cmd']);
  assert.equal(resolveWindowsCommand('codex', { Path: 'C:\\tools' }, both), 'C:\\tools\\codex.exe');

  const across = setFile(['C:\\tools\\a\\codex.cmd', 'C:\\tools\\b\\codex.exe']);
  assert.equal(resolveWindowsCommand('codex', { Path: 'C:\\tools\\a;C:\\tools\\b' }, across), 'C:\\tools\\a\\codex.cmd');

  const reordered = setFile(['C:\\tools\\codex.exe', 'C:\\tools\\codex.cmd']);
  assert.equal(
    resolveWindowsCommand('codex', { Path: 'C:\\tools', PATHEXT: '.CMD;.EXE' }, reordered),
    'C:\\tools\\codex.cmd',
  );
});

test('resolveWindowsCommand never returns extensionless, .ps1 or .js files', () => {
  const isFile = setFile(['C:\\tools\\codex', 'C:\\tools\\codex.ps1', 'C:\\tools\\codex.js']);
  const env = { Path: 'C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD;.JS' };
  assert.equal(resolveWindowsCommand('codex', env, isFile), null);
});

test('resolveWindowsCommand handles Path casing, quoted PATH, empty and relative entries', () => {
  const isFile = setFile(['C:\\tools\\b\\codex.cmd']);
  const env = { Path: ';.;"C:\\tools\\a";;tools\\rel;C:\\tools\\b' };
  assert.equal(resolveWindowsCommand('codex', env, isFile), 'C:\\tools\\b\\codex.cmd');
  assert.equal(resolveWindowsCommand('codex', { PATH: 'C:\\tools\\b' }, isFile), 'C:\\tools\\b\\codex.cmd');
});

test('resolveWindowsCommand defaults PATHEXT, checks absolute bins only there, and returns null when missing', () => {
  const isFile = setFile(['C:\\tools\\codex.cmd', 'C:\\custom\\codex.cmd']);
  assert.equal(resolveWindowsCommand('codex', { Path: 'C:\\tools' }, isFile), 'C:\\tools\\codex.cmd');
  assert.equal(
    resolveWindowsCommand('C:\\custom\\codex', { Path: 'C:\\tools', PATHEXT: '.CMD' }, isFile),
    'C:\\custom\\codex.cmd',
  );
  assert.equal(resolveWindowsCommand('C:\\elsewhere\\codex', { Path: 'C:\\tools' }, isFile), null);
  assert.equal(resolveWindowsCommand('missing', { Path: 'C:\\tools' }, isFile), null);
});

test('escapeCmdArgument escapes spaces, metacharacters, backslashes and quotes', () => {
  assert.equal(escapeCmdArgument('a b', false), '^"a^ b^"');
  assert.equal(escapeCmdArgument('&', true), '^^^"^^^&^^^"');
  assert.equal(escapeCmdArgument('a\\"b', false), String.raw`^"a\\\^"b^"`);
  assert.equal(escapeCmdArgument('a\\\\"b', false), String.raw`^"a\\\\\^"b^"`);
  assert.equal(escapeCmdArgument('dir\\\\', false), String.raw`^"dir\\\\^"`);
  assert.equal(escapeCmdArgument('', false), '^"^"');
});

test('escapeCmdCommand escapes cmd metacharacters in a path', () => {
  assert.equal(escapeCmdCommand('C:\\my dir (x)\\a.cmd'), 'C:\\my^ dir^ ^(x^)\\a.cmd');
});

test('prepareSpawn leaves non-Windows platforms untouched without touching the filesystem', () => {
  let called = false;
  const isFile = () => {
    called = true;
    return true;
  };
  const plan = prepareSpawn('codex', ['--version'], { platform: 'linux', env: {}, isFile });
  assert.deepEqual(plan, { file: 'codex', args: ['--version'], options: {} });
  assert.equal(called, false);
});

test('prepareSpawn resolves .exe without command-line wrapping', () => {
  const isFile = setFile(['C:\\tools\\codex.exe']);
  const plan = prepareSpawn('codex', ['x'], { platform: 'win32', env: { Path: 'C:\\tools' }, isFile });
  assert.deepEqual(plan, { file: 'C:\\tools\\codex.exe', args: ['x'], options: {} });
});

test('prepareSpawn wraps .cmd in cmd.exe with windowsVerbatimArguments', () => {
  const isFile = setFile(['C:\\tools\\codex.cmd']);
  const env = { Path: 'C:\\tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const plan = prepareSpawn('codex', ['--version'], { platform: 'win32', env, isFile });
  assert.equal(plan.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(plan.args[0], '/d');
  assert.equal(plan.args[1], '/s');
  assert.equal(plan.args[2], '/c');
  assert.equal(plan.options.windowsVerbatimArguments, true);
});

test('prepareSpawn rejects a line break in an argument to a .cmd shim', () => {
  const isFile = setFile(['C:\\tools\\codex.cmd']);
  const plan = prepareSpawn('codex', ['bad\narg'], { platform: 'win32', env: { Path: 'C:\\tools' }, isFile });
  assert.match(plan.error, /line break/);
});

/** A Windows fixture project whose .cmd shim records its arguments and exits 3. */
function spawnFixture() {
  const dir = join(tempDir('copass-spawn-'), 'agent dir (x)');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'record.cjs'),
    "const fs = require('node:fs'); const path = require('node:path'); fs.writeFileSync(path.join(__dirname, 'args.json'), JSON.stringify(process.argv.slice(2))); process.exit(3);\n",
  );
  writeFileSync(join(dir, 'copass-fixture.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0record.cjs" %*\r\n`);

  const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  if (process.env.SystemRoot !== undefined) env.SystemRoot = process.env.SystemRoot;
  if (process.env.ComSpec !== undefined) env.ComSpec = process.env.ComSpec;
  return { dir, ctx: fixtureContext(dir, env) };
}

test(
  'launchAgent starts a Windows .cmd shim and every argument arrives unchanged',
  { skip: process.platform !== 'win32' && 'cmd.exe shims only run on Windows' },
  () => {
    const { dir, ctx } = spawnFixture();
    const source = { agent: 'codex', sessionId: '019a1b2c-3d4e-7f00-8a9b-0c1d2e3f4a5b' };
    const ARGS = [
      pointerPrompt(source),
      '[copass: codex session 019a]',
      'say "hi" & exit',
      'a | b > c < d',
      'caret^',
      '%PATH%',
      '!PATH!',
      '(paren)',
      'key=value,x;y',
      'a\\"b',
      'a\\\\"b',
      'C:\\dir\\',
      '',
    ];
    const result = launchAgent({ launch: () => ['copass-fixture', ARGS] }, dir, ctx, source);
    assert.deepEqual(result, { status: 3 });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')), ARGS);
  },
);

test(
  'resumeAgent starts a Windows .cmd shim with the session id and resume prompt',
  { skip: process.platform !== 'win32' && 'cmd.exe shims only run on Windows' },
  () => {
    const { dir, ctx } = spawnFixture();
    const id = '019a1b2c-3d4e-7f00-8a9b-0c1d2e3f4a5b';
    const source = { agent: 'claude-code', sessionId: 'c1d2e3f4-0000-4000-8000-000000000001' };
    const result = resumeAgent(
      { resumeLaunch: (id, prompt) => ['copass-fixture', ['resume', id, prompt]] },
      id,
      dir,
      ctx,
      source,
    );
    assert.deepEqual(result, { status: 3 });
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')),
      ['resume', id, pointerPrompt(source, { resume: true })],
    );
  },
);

test('prepares codex resumeLaunch through cmd.exe on Windows', () => {
  const id = '019a1b2c-3d4e-7f00-8a9b-0c1d2e3f4a5b';
  const prompt = pointerPrompt({ agent: 'codex', sessionId: id }, { resume: true });
  const [bin, args] = codex.resumeLaunch(id, prompt);
  const isFile = setFile(['C:\\tools\\codex.cmd']);
  const env = { Path: 'C:\\tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const plan = prepareSpawn(bin, args, { platform: 'win32', env, isFile });
  assert.equal(plan.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(plan.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(plan.options.windowsVerbatimArguments, true);
  assert.ok(plan.args[3].includes(escapeCmdArgument(id, true)));
  assert.ok(plan.args[3].includes(escapeCmdArgument(prompt, true)));
});
