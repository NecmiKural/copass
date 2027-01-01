#!/usr/bin/env node

/**
 * index.js — copass CLI: continue an unfinished coding session in another AI agent.
 *
 *   copass [relay]        build a hand-over from the latest session in this project
 *   copass list           show the sessions copass can hand over
 *   copass install-skill  let agents pull hand-overs themselves
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { ADAPTERS, AGENT_NAMES, adapterByName } from './agents/index.js';
import {
  cmdExport,
  cmdGet,
  cmdIndex,
  cmdRecall,
  cmdScan,
  cmdSessions,
  cmdSketch,
  cmdStatus,
} from './lib/cli-memory.js';
import { mcpConfigSnippet, runMcpServer } from './lib/mcp.js';
import { recall as recallMemory } from './lib/memory.js';
import { canLaunch, canResume, copyToClipboard, launchAgent, resumeAgent, writeHandover } from './lib/output.js';
import { resolveProject } from './lib/project.js';
import { redact } from './lib/redact.js';
import { buildHandover, defaultContext, findCandidates, findReturn, pickSession } from './lib/relay.js';
import { localTime } from './lib/render.js';
import { installSkill, resolveSkillCommand } from './lib/skill.js';
import { oneLine } from './lib/text.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = PKG.version;

// ─── Output helpers ──────────────────────────────────────────────────────────

const useColor = (stream) => stream.isTTY && !process.env.NO_COLOR;
const paint = (stream) => {
  const on = useColor(stream);
  const code = (n) => (s) => (on ? `\x1b[${n}m${s}\x1b[0m` : String(s));
  return { bold: code(1), dim: code(2), red: code(31), green: code(32), yellow: code(33), cyan: code(36) };
};

function ago(ms, now = Date.now()) {
  const min = Math.round((now - ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

class UsageError extends Error {}

function checkAgent(name, flag) {
  if (name && !adapterByName(name)) throw new UsageError(`Unknown agent for ${flag}: "${name}". Agents: ${AGENT_NAMES.join(', ')}`);
}

const HELP = `
copass ${VERSION} - continue an unfinished coding session in another AI agent

Usage:
  copass [relay] [options]        Build a hand-over from the latest session in this project
  copass list [options]           Show the sessions copass can hand over
  copass sessions [options]       Show sessions, or list indexed sessions with --all/--since/--until
  copass install-skill            Let agents pull hand-overs themselves ("continue where I left off")
  copass mcp [--dir <path>] [--print-config]
                                  Run a read-only stdio MCP server for agents, or print setup instructions
  copass recall <query...>        Search indexed memory across agent sessions
  copass get <session>            Read verbatim turns of one indexed session
  copass scan <needle> <session>  Search literal text in one indexed session
  copass sketch <session>         Sketch the most distinctive turns of a session
  copass index                    Index this project's sessions into memory
  copass status                   Show memory index status
  copass export <out-dir>         Export sessions as ATIF, funes JSONL or Markdown

Relay options:
  --to <agent>        Start that agent here with the hand-over, e.g. --to codex
  --return            With --to: reopen that agent's latest session here and hand over only what it missed (claude-code, codex, opencode)
  --from <agent>      Only consider this agent's sessions
  --session <id>      A specific session (id prefix from \`copass list\`)
  --goal "<text>"     What the next agent should do (default: continue the last request)
  --recall "<query>"  Attach relevant passages from earlier sessions as recalled_memory
  --budget <tokens>   Approximate hand-over size (default 12000)
  --stdout            Print the hand-over instead of copying it (for skills and pipes)
  --no-copy           Leave the clipboard alone
  --exclude <agent>   Ignore an agent's sessions; repeatable (e.g. the agent you are in)
  --include-self      Allow handing over the session copass is running inside

Memory and export options:
  --from <agent>      Agent filter (relay, list, sessions, recall, export, index)
  --from <n>          First turn seq (get, scan, sketch)
  --to <agent>        Target agent (relay); validated as an agent filter on memory/export commands
  --to <n>            Last turn seq (get, scan, sketch)
  --session <id>      Session id prefix (relay, get, scan, sketch, export)
  --exclude <agent>   Ignore an agent's sessions; repeatable (list, sessions, index)
  --k <n>             Number of recall hits (default 8)
  --channel <name>    Recall channel: prompt, reply, tool, plan, compaction (aliases: user, assistant, tools)
  --since <day>       Start day, YYYY-MM-DD (recall, sessions, export)
  --until <day>       End day, YYYY-MM-DD (recall, sessions, export)
  --all               Search or list across all projects/indexed sessions
  --limit <n>         Page size for sessions
  --offset <n>        Page offset for sessions
  --units <n>         Number of sketch units (default 8)
  --context <n>       Scan excerpt context characters (default 100)
  --max-chars <n>     Maximum output characters (get, sketch)
  --format <fmt>      Export format: atif, funes, md (default atif)
  --oneline           One-line recall output
  --ignore-case, -i   Case-insensitive literal scan
  --no-sync           Read memory without syncing the project first
  --json              Print machine-readable JSON
  --print-config      With mcp: print Claude Code, Codex and JSON MCP setup for this command
  --dir <path>        Project directory (default: current directory)
  --no-redact         Keep secrets in output and exports (not recommended)

Agents: ${AGENT_NAMES.join(', ')}

The hand-over is saved to .copass/latest.md (git-ignored) together with the full
transcript, and copied to the clipboard unless --stdout, --no-copy or --to is given.
`;

// ─── relay ───────────────────────────────────────────────────────────────────

function describeStop(session) {
  const { stop, latest } = session;
  if (stop) return `${stop.reason.replace('_', ' ')}${stop.message ? ` — ${oneLine(stop.message, 90)}` : ''}`;
  if (latest.prompt && !latest.started) return 'before answering the last message';
  return null;
}

async function relay(values) {
  checkAgent(values.from, '--from');
  checkAgent(values.to, '--to');
  for (const e of values.exclude ?? []) checkAgent(e, '--exclude');
  const budget = values.budget === undefined ? undefined : Number(values.budget);
  if (budget !== undefined && !(budget >= 1000)) throw new UsageError('--budget must be a number of tokens, at least 1000.');
  if (values.return && !values.to) throw new UsageError('--return needs --to <agent>: the agent whose own session copass reopens.');
  if (values.return && values.from && values.from === values.to) {
    throw new UsageError(`--return --to ${values.to} --from ${values.from}: the work to hand over must come from another agent's session.`);
  }

  const project = resolveProject(values.dir ?? process.cwd());
  const ctx = defaultContext();
  const all = await findCandidates(
    project,
    {
      from: values.from,
      exclude: values.return ? [...(values.exclude ?? []), values.to] : values.exclude,
      includeSelf: values['include-self'] || Boolean(values.session),
    },
    ctx,
  );
  const candidates = values.session ? all.filter((c) => c.id.startsWith(values.session)) : all;
  if (!candidates.length) {
    const scope = values.from ? `${adapterByName(values.from).label} sessions` : 'agent sessions';
    throw new Error(`No ${scope} found for ${project.dir}.${values.session ? ' Check the id with `copass list`.' : ''}`);
  }
  const scrub = !values['no-redact'];
  const picked = await pickSession(candidates, ctx, { redact: scrub });
  if (!picked) throw new Error('Found sessions, but none with a conversation copass could read. Run with COPASS_DEBUG=1 for details.');

  const now = Date.now();
  const target = values.to ? adapterByName(values.to) : null;
  const sourceLabel = picked.adapter.label;
  const targetLabel = target?.label ?? values.to;
  let ret = null;
  let fallback = null;
  let fallbackNote = null;
  if (values.return) {
    if (!canResume(target, ctx)) {
      fallback = 'no-resume';
    } else {
      ret = await findReturn(project, values.to, picked, all, ctx);
      if (ret.fallback) fallback = ret.fallback;
    }
    if (fallback === 'no-resume') {
      fallbackNote = `${targetLabel} can't reopen a session with a prompt — starting a new one with the full hand-over.`;
    } else if (fallback === 'no-session') {
      fallbackNote = `No ${targetLabel} session from this directory to return to — starting a new one with the full hand-over.`;
    } else if (fallback === 'target-newer') {
      fallbackNote = `${targetLabel}'s session ${String(ret.resume.id).slice(0, 8)} is newer than this ${sourceLabel} session — nothing to return with; starting a new one with the full hand-over.${ret.resumeCommand ? ` Reopen it instead with: ${ret.resumeCommand}` : ''}`;
    } else if (fallback === 'nothing-new') {
      fallbackNote = `${sourceLabel} has done nothing since ${targetLabel} last received it — starting a new one with the full hand-over.`;
    } else if (fallback === 'unreadable') {
      fallbackNote = `Could not read ${targetLabel}'s session ${String(ret.resume.id).slice(0, 8)} — starting a new one with the full hand-over.`;
    }
  }

  const recalled = values.recall
    ? await recallForHandover(values.recall, project, picked, ctx)
    : undefined;
  const buildOptions = { budget, goal: values.goal, redact: scrub, now, recalled };
  let returning = Boolean(values.return && ret && !fallback);
  const resumeInfo = returning ? { label: targetLabel, sessionId: ret.resume.id, since: ret.since, others: ret.others } : null;
  let built;
  if (returning) {
    built = buildHandover(picked, project, { ...buildOptions, resume: resumeInfo });
    if (built.storeError) {
      fallbackNote = `Could not save .copass/latest.md (${built.storeError.message}) — ${targetLabel} reopens its session from that file, so without it there is nothing to resume with; starting a new one with the full hand-over.`;
      ret = null;
      returning = false;
      built = buildHandover(picked, project, buildOptions);
    }
  } else {
    built = buildHandover(picked, project, buildOptions);
  }

  let saveError = built.storeError;
  if (!saveError) {
    try {
      writeHandover(built.paths, built.handover, built.transcript);
    } catch (err) {
      saveError = err;
    }
  }

  const out = values.stdout ? process.stderr : process.stdout;
  const c = paint(out);
  if (values.stdout) process.stdout.write(`${built.handover}\n`);
  const doResume = returning && !saveError;
  // Launching points the agent at .copass/latest.md, so it needs a saved file.
  const launchable = target && !saveError ? doResume || canLaunch(target, ctx) : false;
  const clipboard = values.stdout || values['no-copy'] || launchable ? null : copyToClipboard(built.handover);

  const { session } = built;
  const { meta } = picked.session;
  const stop = describeStop(session);
  const contents = [
    `${session.prompts.length} request(s)`,
    session.files.length && `${session.files.length} file(s) changed`,
    session.commands.length && `${session.commands.length} command(s)`,
    session.plan && `plan ${session.plan.items.filter((i) => i.status === 'done').length}/${session.plan.items.length}`,
    session.compaction && 'compaction summary',
  ].filter(Boolean);
  const lines = [
    '',
    fallbackNote && `  ${c.yellow(fallbackNote)}`,
    `  ${c.green('✓')} ${c.bold('Hand-over ready')}`,
    `  From      ${c.cyan(picked.adapter.label)}${meta.title ? ` — "${oneLine(meta.title, 60)}"` : ''} ${c.dim(`(${meta.sessionId.slice(0, 8)}, ${ago(meta.lastActivity, now)})`)}`,
    stop && `  Stopped   ${c.yellow(stop)}`,
    `  Contents  ${contents.join(' · ')}`,
    returning &&
      `  Returning to ${c.cyan(targetLabel)} session ${String(ret.resume.id).slice(0, 8)} — ${ret.since ? `what ${sourceLabel} did after ${localTime(ret.since)}` : `the whole ${sourceLabel} session (${targetLabel} never received it)`}${ret.others?.length ? ` · +${ret.others.length} other session(s) listed in the hand-over` : ''}`,
    `  Size      ~${Math.round(built.handover.length / 4 / 100) / 10}k tokens${built.redactions ? ` · ${built.redactions} secret(s) redacted` : ''}`,
    saveError
      ? `  Saved     ${c.yellow(`not saved — ${saveError.message}`)}`
      : `  Saved     ${relative(process.cwd(), built.paths.latest) || built.paths.latest} ${c.dim('(+ full transcript)')}`,
    clipboard && `  Copied    ${c.green('to the clipboard')} — paste it into ${target ? target.label : 'your next agent'}`,
    !clipboard && !values.stdout && !launchable && !values['no-copy'] && `  Copied    ${c.yellow('no clipboard tool found')} — open the saved file instead`,
    target && !launchable && `  ${c.yellow(`${target.label} can't be started with the hand-over from here — open it and paste.`)}`,
    '',
  ].filter((l) => l !== false && l !== null && l !== undefined);
  out.write(`${lines.join('\n')}\n`);

  if (launchable) {
    out.write(`  ${doResume ? 'Reopening' : 'Starting'} ${target.label}…${target.launchNote ? `\n  ${c.dim(target.launchNote)}` : ''}\n\n`);
    const result = doResume
      ? resumeAgent(target, ret.resume.id, project.dir, ctx, picked.session.meta)
      : launchAgent(target, project.dir, ctx, picked.session.meta);
    const partialNote = doResume
      ? `This hand-over covers only the time ${targetLabel} was away; \`copass --to ${values.to}\` without --return gives the full one.`
      : null;
    if ('error' in result) {
      const copied = copyToClipboard(built.handover);
      out.write(`  ${c.red(`Could not start ${target.label}${result.bin ? ` (\`${result.bin}\`)` : ''}: ${result.error}.`)}${copied ? ' The hand-over is on the clipboard instead.' : ''}\n`);
      if (partialNote) out.write(`  ${c.yellow(partialNote)}\n`);
      out.write('\n');
      process.exitCode = 1;
    } else {
      if (partialNote && result.status !== 0) out.write(`  ${c.yellow(partialNote)}\n\n`);
      process.exitCode = result.status;
    }
  } else if (!values.stdout && !target) {
    out.write(c.dim('  Tip: `copass --to <agent>` starts the next agent with it directly.\n\n'));
  }
}

// ─── list ────────────────────────────────────────────────────────────────────

async function list(values) {
  checkAgent(values.from, '--from');
  for (const e of values.exclude ?? []) checkAgent(e, '--exclude');
  const project = resolveProject(values.dir ?? process.cwd());
  const candidates = await findCandidates(project, { from: values.from, exclude: values.exclude, includeSelf: true }, defaultContext());

  if (values.json) {
    const rows = candidates.map(({ ref, ...c }) => ({
      ...c,
      title: c.title && redact(oneLine(c.title, 200)).text,
      preview: c.preview && redact(oneLine(c.preview, 200)).text,
    }));
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  const c = paint(process.stdout);
  const now = Date.now();
  process.stdout.write(`\n  ${c.bold('copass')} — sessions for ${c.dim(project.dir)}\n\n`);
  if (!candidates.length) process.stdout.write('  None found.\n');
  for (const s of candidates.slice(0, 20)) {
    const label = adapterByName(s.agent).label.padEnd(20);
    const flags = [s.current && c.yellow('this session'), s.background && c.dim('background'), s.score < 3 && c.dim(relative(project.dir, s.cwd ?? '') || s.cwd)].filter(Boolean);
    process.stdout.write(
      `  ${c.cyan(label)} ${ago(s.lastActivity, now).padEnd(12)} ${c.dim(s.id.slice(0, 8))}  ${s.title ? oneLine(s.title, 50) : c.dim(oneLine(s.preview ?? '', 50))}${flags.length ? `  ${flags.join(' ')}` : ''}\n`,
    );
  }
  const found = new Set(candidates.map((s) => s.agent));
  const missing = ADAPTERS.filter((a) => !found.has(a.name)).map((a) => a.label);
  process.stdout.write(`\n  ${c.dim(`Nothing here from: ${missing.join(', ')}`)}\n\n`);
}

// ─── install-skill ───────────────────────────────────────────────────────────

function skill() {
  const command = resolveSkillCommand({ argv1: process.argv[1], root: ROOT, pkgName: PKG.name, env: process.env });
  const written = installSkill(homedir(), command);
  process.stdout.write(`\n  Installed the copass skill for your agents:\n${written.map((f) => `   ${f}`).join('\n')}\n\n  In the next agent, just say "continue where I left off".\n\n`);
}

// ─── mcp ─────────────────────────────────────────────────────────────────────

function mcp(values) {
  if (values['print-config']) {
    const command = resolveSkillCommand({ argv1: process.argv[1], root: ROOT, pkgName: PKG.name, env: process.env });
    process.stdout.write(`${mcpConfigSnippet(command)}\n`);
    return;
  }
  return runMcpServer({ dir: values.dir, version: VERSION });
}

// ─── memory commands ─────────────────────────────────────────────────────────

async function recallForHandover(query, project, picked, ctx) {
  const excludeSession = {
    agent: picked.session.meta.agent,
    sessionId: picked.session.meta.sessionId,
  };
  const found = await recallMemory(query, project, { k: 5, sync: true, excludeSession }, ctx);
  return { query, hits: found.hits, text: found.text };
}

const MEMORY_COMMANDS = {
  recall: cmdRecall,
  get: cmdGet,
  scan: cmdScan,
  sketch: cmdSketch,
  export: cmdExport,
  status: (values, _args, project, ctx, helpers) => cmdStatus(values, project, ctx, helpers),
  index: (values, _args, project, ctx, helpers) => cmdIndex(values, project, ctx, helpers),
  sessions: (values, _args, project, ctx, helpers) => cmdSessions(values, project, ctx, helpers),
};

async function memoryCommand(command, values, positionals) {
  const handler = MEMORY_COMMANDS[command];
  if (!handler) throw new UsageError(`Unknown command "${command}". Run \`copass --help\`.`);
  const project = resolveProject(values.dir ?? process.cwd());
  const ctx = defaultContext();
  const helpers = { UsageError, checkAgent, ago, paint };
  return handler(values, positionals.slice(1), project, ctx, helpers);
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      session: { type: 'string' },
      goal: { type: 'string' },
      recall: { type: 'string' },
      budget: { type: 'string' },
      dir: { type: 'string' },
      exclude: { type: 'string', multiple: true },
      k: { type: 'string' },
      channel: { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      limit: { type: 'string' },
      offset: { type: 'string' },
      units: { type: 'string' },
      context: { type: 'string' },
      format: { type: 'string' },
      'max-chars': { type: 'string' },
      all: { type: 'boolean' },
      oneline: { type: 'boolean' },
      'no-sync': { type: 'boolean' },
      'ignore-case': { type: 'boolean', short: 'i' },
      return: { type: 'boolean' },
      stdout: { type: 'boolean' },
      'no-copy': { type: 'boolean' },
      'include-self': { type: 'boolean' },
      'no-redact': { type: 'boolean' },
      json: { type: 'boolean' },
      'print-config': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void process.stdout.write(`${VERSION}\n`);

  const command = positionals[0] ?? 'relay';
  if (command === 'relay') return relay(values);
  if (command === 'list') return list(values);
  if (command === 'install-skill') return skill();
  if (command === 'mcp') return mcp(values);
  return memoryCommand(command, values, positionals);
}

// `copass list | head` closes the pipe early; that is not an error.
process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main().catch((err) => {
  const c = paint(process.stderr);
  const usage = err instanceof UsageError || err?.code?.startsWith?.('ERR_PARSE_ARGS');
  process.stderr.write(`${c.red('Error:')} ${err.message}${usage ? '' : process.env.COPASS_DEBUG ? `\n${err.stack}` : ''}\n`);
  process.exitCode = usage ? 2 : 1;
});
