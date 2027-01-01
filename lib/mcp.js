/**
 * mcp.js — zero-dependency read-only stdio MCP server for copass.
 *
 * Exposes hand-over and cross-agent memory tools over newline-delimited
 * JSON-RPC 2.0. Nothing here writes to the project or to agent stores; the
 * only files touched are the shared memory index under COPASS_HOME.
 */

import { createInterface } from 'node:readline';

import { AGENT_NAMES, adapterByName } from '../agents/index.js';
import {
  getSessionTurns,
  listIndexedSessions,
  memoryStatus,
  recall,
  scanSession,
  sketchSession,
  syncProject,
} from './memory.js';
import { resolveProject } from './project.js';
import { buildHandover, defaultContext, findCandidates, pickSession } from './relay.js';
import { oneLine } from './text.js';

export const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const INSTRUCTIONS =
  'copass provides read-only, on-demand cross-agent session hand-over and memory across 17 AI coding agents. ' +
  'Call `handover` to pick up an unfinished task with live git state, and call `recall`, `get`, `scan`, `sketch`, ' +
  '`sessions` or `status` on demand for past decisions. Memory is pulled when you ask, never pushed.';

const str = (description) => ({ type: 'string', description });
const int = (description, minimum = 0) => ({ type: 'integer', minimum, description });
const bool = (description) => ({ type: 'boolean', description });

function defineTool(name, description, properties, required) {
  return {
    name,
    description,
    annotations: { ...READ_ONLY },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required ? { required } : {}),
    },
  };
}

export const TOOL_DEFINITIONS = [
  defineTool(
    'handover',
    'Read-only: build a hand-over for the latest unfinished session in the project, with live git state. Never writes to the project.',
    {
      dir: str('Project directory (default: server startup directory).'),
      from: str('Only consider sessions from this agent.'),
      session: str('Session id or prefix to hand over.'),
      goal: str('What the next agent should do.'),
      budget: int('Approximate hand-over size in tokens.', 1000),
      exclude: {
        type: 'array',
        items: { type: 'string' },
        description: 'Agent names whose sessions to ignore.',
      },
      include_self: bool('Allow handing over the session copass is running inside.'),
    },
  ),
  defineTool(
    'recall',
    'Read-only: search indexed memory across agent sessions for past decisions, replies, tools and plans.',
    {
      query: str('Search query.'),
      dir: str('Project directory (default: server startup directory).'),
      all: bool('Search across all projects.'),
      agent: str('Only search sessions from this agent.'),
      channel: str('Filter by channel: prompt, reply, tool, plan, compaction (aliases: user, assistant, tools).'),
      since: str('Start day, YYYY-MM-DD.'),
      until: str('End day, YYYY-MM-DD.'),
      k: int('Number of hits to return.', 1),
      oneline: bool('Return compact one-line hits.'),
    },
    ['query'],
  ),
  defineTool(
    'get',
    'Read-only: read verbatim turns of one indexed session.',
    {
      session_id: str('Session id or prefix (optionally agent:id).'),
      from: int('First turn seq.'),
      to: int('Last turn seq.'),
      max_chars: int('Maximum output characters.', 1),
      dir: str('Project directory (default: server startup directory).'),
    },
    ['session_id'],
  ),
  defineTool(
    'scan',
    'Read-only: search literal text in one indexed session.',
    {
      needle: str('Literal text to search for.'),
      session_id: str('Session id or prefix (optionally agent:id).'),
      from: int('First turn seq.'),
      to: int('Last turn seq.'),
      ignore_case: bool('Case-insensitive search.'),
      context: int('Excerpt context characters.'),
      dir: str('Project directory (default: server startup directory).'),
    },
    ['needle', 'session_id'],
  ),
  defineTool(
    'sketch',
    'Read-only: sketch the most distinctive turns of one indexed session.',
    {
      session_id: str('Session id or prefix (optionally agent:id).'),
      units: int('Number of sketch units.', 1),
      max_chars: int('Maximum output characters.', 1),
      from: int('First turn seq.'),
      to: int('Last turn seq.'),
      dir: str('Project directory (default: server startup directory).'),
    },
    ['session_id'],
  ),
  defineTool(
    'sessions',
    'Read-only: list indexed sessions in the project (syncing the project index first unless all is true).',
    {
      dir: str('Project directory (default: server startup directory).'),
      all: bool('List sessions across all projects.'),
      agent: str('Only list sessions from this agent.'),
      since: str('Start day, YYYY-MM-DD.'),
      until: str('End day, YYYY-MM-DD.'),
      limit: int('Page size.', 1),
      offset: int('Page offset.'),
    },
  ),
  defineTool(
    'status',
    'Read-only: show memory index status, counts and per-agent breakdown.',
    {
      dir: str('Project directory (default: server startup directory).'),
    },
  ),
];

const TOOL_MAP = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function errorPayload(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function resultPayload(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function toolText(text) {
  return { content: [{ type: 'text', text: String(text) }] };
}

function toolError(message) {
  return { content: [{ type: 'text', text: String(message) }], isError: true };
}

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  boolean: (value) => typeof value === 'boolean',
  integer: (value) => Number.isInteger(value),
  array: (value) => Array.isArray(value),
};

function checkItems(key, spec, value) {
  if (spec.items?.type !== 'string' || !Array.isArray(value)) return null;
  if (value.some((item) => typeof item !== 'string')) {
    return `Argument "${key}" must contain only strings.`;
  }
  return null;
}

function checkValue(key, spec, value) {
  const check = TYPE_CHECKS[spec.type];
  if (check && !check(value)) return `Argument "${key}" must be of type ${spec.type}.`;
  if (spec.minimum !== undefined && value < spec.minimum) {
    return `Argument "${key}" must be >= ${spec.minimum}.`;
  }
  return checkItems(key, spec, value);
}

function checkArgTypes(specs, args) {
  for (const [key, spec] of Object.entries(specs)) {
    if (args[key] === undefined) continue;
    const error = checkValue(key, spec, args[key]);
    if (error) return error;
  }
  return null;
}

function checkRequired(required = [], args) {
  for (const name of required) {
    const value = args[name];
    if (typeof value !== 'string' || value.trim() === '') {
      return `Required argument "${name}" must be a non-empty string.`;
    }
  }
  return null;
}

function validateArgs(def, args) {
  const { properties, required } = def.inputSchema;
  const unknown = Object.keys(args).filter((key) => !Object.hasOwn(properties, key));
  if (unknown.length > 0) return { ok: false, error: `Unknown argument(s): ${unknown.join(', ')}` };
  const requiredError = checkRequired(required, args);
  if (requiredError) return { ok: false, error: requiredError };
  const typeError = checkArgTypes(properties, args);
  if (typeError) return { ok: false, error: typeError };
  return { ok: true, args };
}

function checkAgent(name, flag) {
  if (!name) return;
  if (!adapterByName(name)) {
    throw new Error(`Unknown agent for ${flag}: "${name}". Agents: ${AGENT_NAMES.join(', ')}`);
  }
}

function projectFor(args, base) {
  return resolveProject(args.dir ?? base.defaultDir);
}

function filterBySession(candidates, prefix) {
  if (!prefix) return candidates;
  return candidates.filter((candidate) => candidate.id.startsWith(prefix));
}

async function runHandover(args, base) {
  checkAgent(args.from, 'from');
  for (const name of args.exclude ?? []) checkAgent(name, 'exclude');
  const project = projectFor(args, base);
  const options = {
    from: args.from,
    exclude: args.exclude,
    includeSelf: Boolean(args.include_self) || Boolean(args.session),
  };
  const all = await findCandidates(project, options, base.ctx);
  const candidates = filterBySession(all, args.session);
  if (!candidates.length) throw new Error(`No agent sessions found for ${project.dir}.`);
  const picked = await pickSession(candidates, base.ctx);
  if (!picked) throw new Error('Found sessions, but none with a conversation copass could read.');
  const built = buildHandover(picked, project, { dryRun: true, budget: args.budget, goal: args.goal });
  return built.handover;
}

async function runRecall(args, base) {
  checkAgent(args.agent, 'agent');
  const project = projectFor(args, base);
  const options = {
    k: args.k,
    agent: args.agent,
    channel: args.channel,
    since: args.since,
    until: args.until,
    all: Boolean(args.all),
    oneline: Boolean(args.oneline),
  };
  const result = await recall(args.query, project, options, base.ctx);
  return result.text;
}

async function runGet(args, base) {
  const project = projectFor(args, base);
  const options = { from: args.from, to: args.to, maxChars: args.max_chars };
  const result = await getSessionTurns(args.session_id, project, options, base.ctx);
  return result.text;
}

async function runScan(args, base) {
  const project = projectFor(args, base);
  const options = {
    from: args.from,
    to: args.to,
    ignoreCase: Boolean(args.ignore_case),
    context: args.context,
  };
  const result = await scanSession(args.needle, args.session_id, project, options, base.ctx);
  return result.text;
}

async function runSketch(args, base) {
  const project = projectFor(args, base);
  const options = { units: args.units, maxChars: args.max_chars, from: args.from, to: args.to };
  const result = await sketchSession(args.session_id, project, options, base.ctx);
  return result.text;
}

function sessionAgentLabel(name) {
  const adapter = adapterByName(name);
  if (!adapter || adapter.label === name) return String(name);
  return `${name} (${adapter.label})`;
}

function sessionWhen(ts) {
  return Number.isFinite(ts) ? new Date(ts).toISOString() : 'unknown';
}

function rawSessionTitle(row) {
  return row.title ? row.title : row.preview;
}

function sessionTitleSuffix(row) {
  const title = oneLine(rawSessionTitle(row) ?? '', 120);
  return title ? ` ${title}` : '';
}

function formatSessionRow(row) {
  return `${sessionAgentLabel(row.agent)} ${row.sessionId} ${sessionWhen(row.lastActivity)}${sessionTitleSuffix(row)}`;
}

function sessionsTrailer(rows, offset, total) {
  const end = offset + rows.length;
  const start = rows.length ? offset + 1 : end;
  const more = total > end ? ` (continue with --offset ${end})` : '';
  return `Showing ${start}-${end} of ${total}${more}`;
}

function formatSessionsText(page) {
  const rows = Array.isArray(page.rows) ? page.rows : [];
  const lines = rows.length ? rows.map(formatSessionRow) : ['No sessions.'];
  lines.push(sessionsTrailer(rows, page.offset, page.total));
  return lines.join('\n');
}

async function runSessions(args, base) {
  checkAgent(args.agent, 'agent');
  const project = projectFor(args, base);
  if (!args.all) await syncProject(project, {}, base.ctx);
  const options = {
    all: Boolean(args.all),
    agent: args.agent,
    since: args.since,
    until: args.until,
    limit: args.limit,
    offset: args.offset,
  };
  const listed = await listIndexedSessions(project, options, base.ctx);
  return formatSessionsText(listed);
}

function formatStatusText(status) {
  const agents = Object.entries(status.byAgent ?? {})
    .map(([name, counts]) => `${name} ${counts.sessions}/${counts.turns}/${counts.chunks}`)
    .join(', ');
  const where = status.exists ? status.dbPath : `${status.dbPath} (not created)`;
  return [
    `memory    ${where}`,
    `sessions  ${status.sessions} · turns ${status.turns} · chunks ${status.chunks} · projects ${status.projects}`,
    `stale     ${status.stale}`,
    `agents    ${agents || 'none'}`,
  ].join('\n');
}

async function runStatus(args, base) {
  const project = projectFor(args, base);
  const status = await memoryStatus(project, base.ctx);
  return formatStatusText(status);
}

const TOOL_HANDLERS = {
  handover: runHandover,
  recall: runRecall,
  get: runGet,
  scan: runScan,
  sketch: runSketch,
  sessions: runSessions,
  status: runStatus,
};

function pickArgs(params) {
  return params.arguments !== undefined ? params.arguments : params.args;
}

function toolCallArgs(params) {
  const raw = params ? pickArgs(params) : undefined;
  return raw !== undefined ? raw : {};
}

async function callTool(params, base) {
  const name = params?.name;
  const def = TOOL_MAP.get(name);
  if (!def) throw new RpcError(-32602, `Unknown tool: ${name ?? '(missing)'}`);
  const args = toolCallArgs(params);
  if (!isPlainObject(args)) throw new RpcError(-32602, 'Invalid params: arguments must be an object.');
  const validation = validateArgs(def, args);
  if (!validation.ok) return toolError(validation.error);
  try {
    return toolText(await TOOL_HANDLERS[name](validation.args, base));
  } catch (err) {
    return toolError(messageOf(err));
  }
}

function initializeResult(params, base) {
  const requested = params?.protocolVersion;
  const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : '2025-03-26';
  return {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'copass', version: base.version },
    instructions: INSTRUCTIONS,
  };
}

async function dispatchMethod(method, params, base) {
  if (method === 'initialize') return initializeResult(params, base);
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOL_DEFINITIONS };
  if (method === 'tools/call') return callTool(params, base);
  throw new RpcError(-32601, `Method not found: ${method}`);
}

async function processMessage(msg, base) {
  if (!isPlainObject(msg)) return errorPayload(null, -32600, 'Invalid Request');
  if (!Object.prototype.hasOwnProperty.call(msg, 'id')) return null;
  try {
    return resultPayload(msg.id, await dispatchMethod(msg.method, msg.params, base));
  } catch (err) {
    if (err instanceof RpcError) return errorPayload(msg.id, err.code, err.message);
    return errorPayload(msg.id, -32603, messageOf(err));
  }
}

/**
 * Create a stdio MCP server over the given streams.
 *
 * @param {{ input: import('node:stream').Readable, output: import('node:stream').Writable, defaultDir?: string, ctx?: object, version?: string }} options
 */
export function createMcpServer({
  input,
  output,
  defaultDir = process.cwd(),
  ctx = defaultContext(),
  version = '0.0.0',
}) {
  const base = { defaultDir, ctx, version };
  const rl = createInterface({ input, crlfDelay: Infinity });
  const write = (payload) => output.write(`${JSON.stringify(payload)}\n`);
  let chain = Promise.resolve();

  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      write(errorPayload(null, -32700, 'Parse error'));
      return;
    }
    const response = await processMessage(msg, base);
    if (response !== null) write(response);
  };

  rl.on('line', (line) => {
    chain = chain.then(() => handleLine(line));
  });

  const done = new Promise((resolve) => {
    rl.on('close', () => {
      chain.then(resolve);
    });
  });

  return { close: () => rl.close(), done };
}

/** Run the stdio MCP server over process.stdin / process.stdout. */
export async function runMcpServer({ dir, version } = {}) {
  const server = createMcpServer({
    input: process.stdin,
    output: process.stdout,
    defaultDir: dir ?? process.cwd(),
    ctx: defaultContext(),
    version,
  });
  await server.done;
}

function tokenizeCommand(command) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(String(command ?? ''))) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function parseMcpCommand(command) {
  const tokens = tokenizeCommand(command);
  const [cmd = 'copass', ...args] = tokens;
  return { command: cmd, args: [...args, 'mcp'] };
}

/** Ready-to-paste setup instructions for Claude Code, Codex and generic MCP clients. */
export function mcpConfigSnippet(command) {
  const raw = String(command ?? 'copass');
  const spec = parseMcpCommand(raw);
  const json = JSON.stringify({ mcpServers: { copass: spec } }, null, 2);
  return [
    'Add copass as a read-only MCP server:',
    '',
    'Claude Code:',
    `  claude mcp add -s user copass -- ${raw} mcp`,
    '',
    'Codex:',
    `  codex mcp add copass -- ${raw} mcp`,
    '',
    'Other MCP clients (JSON):',
    json,
  ].join('\n');
}
