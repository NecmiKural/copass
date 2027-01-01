import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import * as claude from '../agents/claude-code.js';
import { createMcpServer, mcpConfigSnippet, SUPPORTED_PROTOCOLS } from '../lib/mcp.js';
import { installSkill } from '../lib/skill.js';
import { fixtureContext, tempDir, writeTree } from './helpers.js';

const INDEX = fileURLToPath(new URL('../index.js', import.meta.url));
const MAIN = '11111111-2222-4333-8444-555555555555';
const SECOND = '22222222-2222-4333-8444-555555555555';
const THIRD = '33333333-2222-4333-8444-555555555555';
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

function emptyEnv() {
  const home = tempDir('copass-mcp-empty-home-');
  const projectDir = tempDir('copass-mcp-empty-proj-');
  const env = fixtureContext(home, { COPASS_HOME: join(home, 'copass-data') });
  return { home, projectDir, ctx: env };
}

function makeWorld() {
  const home = tempDir('copass-mcp-home-');
  const copassHome = join(home, 'copass-data');
  const projectDir = join(tempDir('copass-mcp-proj-'), 'app');
  writeTree(projectDir, { 'README.md': 'x' });
  writeTree(home, {
    [claudeFile(projectDir, MAIN)]: [
      userRec(MAIN, projectDir, at(20, 0, 0), 'Why did we pick postgres for the main store?'),
      assistantRec(MAIN, projectDir, at(20, 0, 10), 'We pick postgres because the audit log needs transactions.'),
      userRec(MAIN, projectDir, at(20, 1, 0), 'Literal a.*b marker with Needle Case'),
      assistantRec(MAIN, projectDir, at(20, 1, 10), 'Got it.'),
      ...toolRecords(MAIN, projectDir, at(20, 2, 0), 'Bash', { command: 'node scripts/backfill.js' }),
      { type: 'custom-title', customTitle: 'Postgres decision', sessionId: MAIN },
    ],
    [claudeFile(projectDir, SECOND)]: [
      userRec(SECOND, projectDir, at(21, 0, 0), 'Second session prompt'),
      assistantRec(SECOND, projectDir, at(21, 0, 10), 'Second session reply.'),
    ],
    [claudeFile(projectDir, THIRD)]: [
      userRec(THIRD, projectDir, at(22, 0, 0), 'Third session prompt'),
      assistantRec(THIRD, projectDir, at(22, 0, 10), 'Third session reply.'),
    ],
  });
  const ctx = fixtureContext(home, { COPASS_HOME: copassHome });
  return { home, copassHome, projectDir, ctx };
}

function startClient(ctx, defaultDir, version = '9.9.9') {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createMcpServer({ input, output, defaultDir, ctx, version });
  const queued = [];
  const waiters = [];
  let buffer = '';
  let nextId = 0;
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queued.push(message);
    }
  });
  const next = () => (queued.length ? Promise.resolve(queued.shift()) : new Promise((resolve) => waiters.push(resolve)));
  const send = (message) => input.write(`${JSON.stringify(message)}\n`);
  const request = (method, params) => {
    const id = ++nextId;
    const message = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    send(message);
    return next();
  };
  const notify = (method, params) => {
    const message = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    send(message);
  };
  return {
    request,
    notify,
    sendRaw: (text) => input.write(text),
    next,
    queuedCount: () => queued.length,
    close: async () => {
      input.end();
      await server.done;
    },
  };
}

async function callTool(client, name, args) {
  const response = await client.request('tools/call', { name, arguments: args });
  const result = response.result;
  const text = result?.content?.[0]?.text;
  assert.ok(result && !result.isError, `${name} failed: ${text ?? JSON.stringify(response)}`);
  return text;
}

function extractConfig(snippet) {
  const start = snippet.indexOf('{');
  const end = snippet.lastIndexOf('}');
  assert.ok(start >= 0 && end > start, 'snippet contains JSON');
  return JSON.parse(snippet.slice(start, end + 1)).mcpServers.copass;
}

test('initialize negotiates versions, ping works, notifications stay silent and JSON-RPC errors are exact', async () => {
  const world = emptyEnv();
  const client = startClient(world.ctx, world.projectDir, '1.2.3');

  const known = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(known.result.protocolVersion, '2025-06-18');
  assert.deepEqual(known.result.capabilities, { tools: {} });
  assert.deepEqual(known.result.serverInfo, { name: 'copass', version: '1.2.3' });
  assert.match(known.result.instructions, /read-only/i);
  assert.match(known.result.instructions, /handover/);
  assert.deepEqual(SUPPORTED_PROTOCOLS, ['2025-06-18', '2025-03-26', '2024-11-05']);

  const fallback = await client.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(fallback.result.protocolVersion, '2025-03-26');

  const ping = await client.request('ping');
  assert.deepEqual(ping.result, {});

  client.notify('notifications/initialized');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(client.queuedCount(), 0, 'notifications produce no output');

  const unknownMethod = await client.request('nope/method');
  assert.equal(unknownMethod.error.code, -32601);
  assert.match(unknownMethod.error.message, /nope\/method/);

  client.sendRaw('{not json\n');
  const parseError = await client.next();
  assert.equal(parseError.id, null);
  assert.equal(parseError.error.code, -32700);
  assert.equal(parseError.error.message, 'Parse error');

  await client.close();
});

test('tools/list exposes seven read-only tools and tools/call validates params strictly', async () => {
  const world = emptyEnv();
  const client = startClient(world.ctx, world.projectDir);

  const listed = await client.request('tools/list');
  const tools = listed.result.tools;
  assert.equal(tools.length, 7);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['get', 'handover', 'recall', 'scan', 'sessions', 'sketch', 'status'],
  );
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.idempotentHint, true, tool.name);
    assert.equal(tool.annotations.openWorldHint, false, tool.name);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }

  const unknownTool = await client.request('tools/call', { name: 'bogus', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);

  const unknownArg = await client.request('tools/call', {
    name: 'recall',
    arguments: { query: 'postgres', bogus: 1 },
  });
  assert.equal(unknownArg.result.isError, true);
  assert.match(unknownArg.result.content[0].text, /bogus/);
  assert.match(unknownArg.result.content[0].text, /Unknown argument/);

  const missing = await client.request('tools/call', { name: 'recall', arguments: {} });
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /required/i);

  const badArgs = await client.request('tools/call', { name: 'recall', arguments: [] });
  assert.equal(badArgs.error.code, -32602);

  await client.close();
});

test('all seven tools work against a real fixture and handover never creates .copass', async () => {
  const world = makeWorld();
  const client = startClient(world.ctx, world.projectDir);

  const handover = await callTool(client, 'handover', { dir: world.projectDir });
  assert.match(handover, /handover/i);
  assert.match(handover, /Third session prompt/);
  assert.equal(existsSync(join(world.projectDir, '.copass')), false, 'handover must stay read-only');

  const badFrom = await client.request('tools/call', {
    name: 'handover',
    arguments: { dir: world.projectDir, from: 'missing-agent' },
  });
  assert.equal(badFrom.result.isError, true);
  assert.match(badFrom.result.content[0].text, /Unknown agent/);

  const badExclude = await client.request('tools/call', {
    name: 'handover',
    arguments: { dir: world.projectDir, exclude: ['missing-agent'] },
  });
  assert.equal(badExclude.result.isError, true);
  assert.match(badExclude.result.content[0].text, /Unknown agent/);

  const recalled = await callTool(client, 'recall', { query: 'postgres', dir: world.projectDir });
  assert.match(recalled, /postgres/);
  assert.match(recalled, /score=/);
  assert.equal(existsSync(join(world.copassHome, 'memory.sqlite')), true);

  const got = await callTool(client, 'get', {
    session_id: MAIN,
    dir: world.projectDir,
    from: 0,
    to: 1,
  });
  assert.match(got, /#0 /);
  assert.match(got, /turns 0-1 of/);
  assert.match(got, /Why did we pick postgres/);

  const scanned = await callTool(client, 'scan', {
    needle: 'Literal a.*b marker',
    session_id: MAIN,
    dir: world.projectDir,
  });
  assert.match(scanned, /1 hit\(s\)/);
  assert.match(scanned, /Literal a\.\*b marker/);

  const sketched = await callTool(client, 'sketch', {
    session_id: MAIN,
    dir: world.projectDir,
    units: 3,
  });
  assert.match(sketched, /^sketch /);
  assert.match(sketched, /a sketch samples/);

  const sessions = await callTool(client, 'sessions', { dir: world.projectDir, limit: 1 });
  assert.match(sessions, /Showing 1-1 of 3 \(continue with --offset 1\)/);
  assert.match(sessions, /claude-code/);
  assert.match(sessions, /\d{4}-\d{2}-\d{2}T/);

  const status = await callTool(client, 'status', { dir: world.projectDir });
  assert.match(status, /memory/);
  assert.ok(status.includes(join(world.copassHome, 'memory.sqlite')));
  assert.match(status, /sessions\s+3/);
  assert.match(status, /stale\s+0/);
  assert.match(status, /claude-code/);
  assert.equal(existsSync(join(world.projectDir, '.copass')), false);

  await client.close();
});

function runMcpChild(messages, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX, 'mcp'], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.stdin.write(`${messages.map((msg) => JSON.stringify(msg)).join('\n')}\n`);
    child.stdin.end();
  });
}

test('spawned `copass mcp` server exits cleanly and writes only JSON-RPC lines to stdout', async () => {
  const world = makeWorld();
  const messages = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'status', arguments: { dir: world.projectDir } } },
  ];
  const env = {
    ...process.env,
    HOME: world.home,
    USERPROFILE: world.home,
    CLAUDE_CONFIG_DIR: join(world.home, '.claude'),
    COPASS_HOME: world.copassHome,
    NO_COLOR: '1',
  };
  const result = await runMcpChild(messages, env, world.projectDir);
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 3);
  const responses = lines.map((line) => JSON.parse(line));
  for (const response of responses) {
    assert.equal(response.jsonrpc, '2.0');
    assert.ok(Object.hasOwn(response, 'id'));
    assert.ok('result' in response || 'error' in response);
  }
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.serverInfo.name, 'copass');
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].result.tools.length, 7);
  assert.equal(responses[2].id, 3);
  assert.match(responses[2].result.content[0].text, /memory/);
});

test('`copass mcp --print-config` prints Claude Code, Codex and JSON setup', () => {
  const world = emptyEnv();
  const result = spawnSync(process.execPath, [INDEX, 'mcp', '--print-config'], {
    cwd: world.projectDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: world.home,
      USERPROFILE: world.home,
      CLAUDE_CONFIG_DIR: join(world.home, '.claude'),
      COPASS_HOME: join(world.home, 'copass-data'),
      NO_COLOR: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /claude mcp add/);
  assert.match(result.stdout, /codex mcp add/);
  assert.match(result.stdout, /"mcpServers"/);

  assert.deepEqual(extractConfig(mcpConfigSnippet('copass')), { command: 'copass', args: ['mcp'] });
  assert.deepEqual(extractConfig(mcpConfigSnippet('npx -y @necmikural/copass')), {
    command: 'npx',
    args: ['-y', '@necmikural/copass', 'mcp'],
  });
  assert.deepEqual(extractConfig(mcpConfigSnippet('node "/path/index.js"')), {
    command: 'node',
    args: ['/path/index.js', 'mcp'],
  });
});

test('installSkill writes updated SKILL.md to shared and existing agent homes including .hermes', () => {
  const home = tempDir('copass-skill-home-');
  mkdirSync(join(home, '.hermes'), { recursive: true });
  const written = installSkill(home, 'copass');
  assert.ok(written.some((p) => p.endsWith(join('.agents', 'skills', 'copass', 'SKILL.md'))));
  assert.ok(written.some((p) => p.endsWith(join('.hermes', 'skills', 'copass', 'SKILL.md'))));
  assert.ok(!written.some((p) => p.includes('.claude')));
  const content = readFileSync(written[0], 'utf8');
  assert.match(content, /copass relay --stdout --no-copy --exclude/);
  assert.match(content, /--channel reply/);
  assert.match(content, /MCP server/);
});
