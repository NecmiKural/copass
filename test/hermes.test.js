import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import * as hermes from '../agents/hermes.js';
import { adapterByName } from '../agents/index.js';
import { resolveProject } from '../lib/project.js';
import { fixtureContext, tempDir } from './helpers.js';

function createMinimalDb(file, setup) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, started_at REAL);
      CREATE TABLE messages (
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
    setup(db);
  } finally {
    db.close();
  }
}

function createFullDb(file, setup) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT,
        started_at REAL,
        source TEXT,
        model TEXT,
        parent_session_id TEXT,
        title TEXT,
        git_branch TEXT,
        end_reason TEXT,
        ended_at REAL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        tool_call_id TEXT,
        tool_calls TEXT,
        tool_name TEXT,
        timestamp REAL NOT NULL,
        finish_reason TEXT,
        reasoning TEXT,
        reasoning_content TEXT
      );
    `);
    setup(db);
  } finally {
    db.close();
  }
}

test('hermes is registered in agents/index.js and launch returns null', () => {
  assert.equal(adapterByName('hermes'), hermes);
  assert.equal(hermes.launch(), null);
});

test('returns empty array when state.db is missing or lacks required columns', async () => {
  const home = tempDir('copass-hermes-home-');
  const projDir = tempDir('copass-hermes-proj-');
  const proj = resolveProject(projDir);
  assert.deepEqual(await hermes.findSessions(proj, fixtureContext(home)), []);

  const hermesDir = join(home, '.hermes');
  mkdirSync(hermesDir, { recursive: true });
  const db = new DatabaseSync(join(hermesDir, 'state.db'));
  try {
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY); CREATE TABLE messages (id INTEGER PRIMARY KEY);');
  } finally {
    db.close();
  }
  assert.deepEqual(await hermes.findSessions(proj, fixtureContext(home)), []);
});

test('reads minimal schema ordered by id even when timestamps go backwards', async () => {
  const home = tempDir('copass-hermes-min-home-');
  const projDir = tempDir('copass-hermes-min-proj-');
  const otherDir = tempDir('copass-hermes-other-');
  const customHome = join(home, 'custom-hermes');
  mkdirSync(customHome, { recursive: true });

  createMinimalDb(join(customHome, 'state.db'), (db) => {
    const s = db.prepare('INSERT INTO sessions (id, cwd, started_at) VALUES (?, ?, ?)');
    s.run('s1', projDir, 1767225600);
    s.run('s-other', otherDir, 1767225600);
    s.run('s-empty', projDir, 1767225600);

    const m = db.prepare(
      'INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp, reasoning, reasoning_content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    // Out-of-order timestamps: id order must win.
    m.run('s1', 'user', '   ', null, null, null, 1767225605, null, null);
    m.run('s1', 'user', 'Fix the failing build', null, null, null, 1767225605, null, null);
    m.run(
      's1',
      'assistant',
      'Checking files.',
      null,
      JSON.stringify([
        { id: 'c1', function: { name: 'terminal', arguments: JSON.stringify({ command: 'npm test' }) } },
        { id: 'c2', function: { name: 'write_file', arguments: { path: 'src/a.js' } } },
        { id: 'c3', function: { name: 'read_file', arguments: JSON.stringify({ file_path: 'README.md' }) } },
        { id: 'c4', function: { name: 'search_files', arguments: JSON.stringify({ pattern: 'TODO' }) } },
        { id: 'c5', function: { name: 'web_fetch', arguments: JSON.stringify({ url: 'https://example.com' }) } },
        {
          id: 'c6',
          function: {
            name: 'todo_write',
            arguments: JSON.stringify({
              todos: [
                { content: 'Reproduce failure', status: 'completed' },
                { text: 'Patch bug', status: 'in_progress' },
                { subject: '', status: 'pending' },
              ],
            }),
          },
        },
        { function: { name: '', arguments: '{}' } },
      ]),
      null,
      1767225601,
      'internal thought',
      'secret reasoning',
    );
    m.run('s1', 'tool', 'exit code 1\nAssertionError: boom', 'c1', null, 'terminal', 1767225602, null, null);
    m.run('s1', 'tool', 'written', 'c2', null, 'write_file', 1767225602, null, null);
    m.run('s1', 'tool', 'ok', 'unknown-id', null, 'other', 1767225602, null, null);
    m.run('s1', 'system', 'ignored', null, null, null, 1767225603, null, null);
    m.run('s1', 'assistant', 'Done patching.', null, null, null, 1767225600, null, 'more reasoning');
    m.run('s-other', 'user', 'unrelated', null, null, null, 1767225700, null, null);
    m.run('s-empty', 'system', 'only system', null, null, null, 1767225700, null, null);
  });

  const ctx = fixtureContext(home, { HERMES_HOME: customHome, HERMES_SESSION_ID: 's1' });
  const found = await hermes.findSessions(resolveProject(projDir), ctx);
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 's1');
  assert.equal(found[0].preview, 'Fix the failing build');
  assert.equal(found[0].current, true);
  assert.equal(found[0].background, false);
  assert.equal(found[0].lastActivity, 1767225605 * 1000);

  const loaded = await hermes.loadSession(found[0], ctx);
  assert.equal(loaded.meta.agent, 'hermes');
  assert.equal(loaded.meta.sessionId, 's1');
  assert.equal(loaded.meta.startedAt, 1767225600 * 1000);
  const ev = loaded.events;
  assert.equal(ev[0].kind, 'prompt');
  assert.equal(ev[0].text, 'Fix the failing build');
  assert.equal(ev[1].kind, 'reply');
  assert.equal(ev[1].text, 'Checking files.');
  assert.equal(ev[1].final, undefined);
  assert.equal(ev.some((e) => e.kind === 'reply' && e.text.includes('reasoning')), false);

  const cmd = ev.find((e) => e.kind === 'tool' && e.tool === 'terminal');
  assert.deepEqual({ action: cmd.action, target: cmd.target, ok: cmd.ok, exit: cmd.exit }, { action: 'command', target: 'npm test', ok: false, exit: 1 });
  assert.match(cmd.error, /AssertionError: boom/);

  const edit = ev.find((e) => e.kind === 'tool' && e.tool === 'write_file');
  assert.deepEqual({ action: edit.action, target: edit.target, ok: edit.ok }, { action: 'edit', target: 'src/a.js', ok: true });

  const read = ev.find((e) => e.kind === 'tool' && e.tool === 'read_file');
  assert.equal(read.action, 'read');
  assert.equal(read.target, 'README.md');

  const search = ev.find((e) => e.kind === 'tool' && e.tool === 'search_files');
  assert.equal(search.action, 'search');
  assert.equal(search.target, 'TODO');

  const other = ev.find((e) => e.kind === 'tool' && e.tool === 'web_fetch');
  assert.equal(other.action, 'other');
  assert.equal(other.target, 'https://example.com');

  const plan = ev.find((e) => e.kind === 'plan');
  assert.deepEqual(plan.items, [
    { text: 'Reproduce failure', status: 'done' },
    { text: 'Patch bug', status: 'active' },
  ]);
  assert.equal(ev.some((e) => e.kind === 'tool' && e.tool === 'todo_write'), false);

  const finalReply = ev.at(-1);
  assert.equal(finalReply.kind, 'reply');
  assert.equal(finalReply.text, 'Done patching.');
  assert.equal(finalReply.final, true);
});

test('reads full schema: skips subagents, marks non-cli background, records stop and partial reply', async () => {
  const home = tempDir('copass-hermes-full-home-');
  const projDir = tempDir('copass-hermes-full-proj-');
  const hermesDir = join(home, '.hermes');
  mkdirSync(hermesDir, { recursive: true });

  createFullDb(join(hermesDir, 'state.db'), (db) => {
    const s = db.prepare(
      'INSERT INTO sessions (id, cwd, started_at, source, model, parent_session_id, title, git_branch, end_reason, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    s.run('sub1', projDir, 1767225600, 'cli', 'hermes-4', 'cli1', 'Sub', 'main', null, null);
    s.run('tg1', projDir, 1767225610, 'telegram', 'hermes-4', null, 'TG task', 'feat', 'rate_limit', 1767225690);
    s.run('cli1', projDir, 1767225620, 'cli', 'hermes-4', null, 'CLI task', 'main', 'completed', 1767225650);

    const m = db.prepare('INSERT INTO messages (session_id, role, content, timestamp, finish_reason) VALUES (?, ?, ?, ?, ?)');
    m.run('sub1', 'user', 'subagent prompt', 1767225700, null);
    m.run('tg1', 'user', 'ship it', 1767225611, null);
    m.run('tg1', 'assistant', 'Cut off mid', 1767225612, 'length');
    m.run('cli1', 'user', 'hello', 1767225621, null);
    m.run('cli1', 'assistant', 'hi', 1767225622, 'stop');
  });

  const ctx = fixtureContext(home);
  const found = await hermes.findSessions(resolveProject(projDir), ctx);
  assert.deepEqual(
    found.map((c) => ({ id: c.id, background: c.background, title: c.title })),
    [
      { id: 'cli1', background: false, title: 'CLI task' },
      { id: 'tg1', background: true, title: 'TG task' },
    ],
  );

  const tg = await hermes.loadSession(found[1], ctx);
  assert.equal(tg.meta.model, 'hermes-4');
  assert.equal(tg.meta.branch, 'feat');
  assert.equal(tg.events[1].partial, true);
  assert.equal(tg.events.at(-1).kind, 'stop');
  assert.equal(tg.events.at(-1).reason, 'rate_limit');

  const cli = await hermes.loadSession(found[0], ctx);
  assert.equal(cli.events.some((e) => e.kind === 'stop'), false);
});

test('clips long tool error output, detects Error: prefix, and rejects unreadable db', async () => {
  const home = tempDir('copass-hermes-err-home-');
  const projDir = tempDir('copass-hermes-err-proj-');
  const hermesDir = join(home, '.hermes');
  mkdirSync(hermesDir, { recursive: true });
  const longErr = `Error: ${'x'.repeat(2000)}TAIL_MARKER`;

  createMinimalDb(join(hermesDir, 'state.db'), (db) => {
    db.prepare('INSERT INTO sessions (id, cwd, started_at) VALUES (?, ?, ?)').run('s-err', projDir, 1767225600);
    const m = db.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, timestamp) VALUES (?, ?, ?, ?, ?, ?)');
    m.run('s-err', 'user', 'run task', null, null, 1767225601);
    m.run('s-err', 'assistant', '', null, JSON.stringify([{ id: 'e1', function: { name: 'terminal', arguments: '{"cmd":"fail"}' } }]), 1767225602);
    m.run('s-err', 'tool', longErr, 'e1', null, 1767225603);
    // Negative timestamp and zero timestamp stay ignored cleanly.
    m.run('s-err', 'assistant', 'done', null, null, 0);
  });

  const ctx = fixtureContext(home);
  const found = await hermes.findSessions(resolveProject(projDir), ctx);
  assert.equal(found.length, 1);
  const loaded = await hermes.loadSession({ id: 's-err', cwd: projDir, lastActivity: found[0].lastActivity }, ctx);
  const toolEv = loaded.events.find((e) => e.kind === 'tool');
  assert.equal(toolEv.ok, false);
  assert.equal(toolEv.exit, undefined);
  assert.equal(toolEv.error.length, 1500);
  assert.match(toolEv.error, /TAIL_MARKER$/);
  assert.equal(loaded.events.at(-1).ts, undefined);

  const missingCtx = fixtureContext(tempDir('copass-hermes-missing-'));
  await assert.rejects(() => hermes.loadSession({ id: 'x', ref: { db: join(missingCtx.home, 'missing.db') } }, missingCtx), /Cannot open Hermes database/);
});
