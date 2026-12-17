/**
 * output.js — where a hand-over goes: the project's .copass/ folder, the
 * clipboard, or straight into the next agent.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareSpawn } from './spawn.js';

const KEEP = 10;
const STORE = '.copass';

/**
 * Paths for a new hand-over. The transcript path must be known before the
 * hand-over is rendered, because the hand-over points at it.
 *
 * @param {string} projectDir
 * @param {number} now
 */
export function handoverPaths(projectDir, now) {
  const dir = join(projectDir, STORE);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return {
    dir,
    handover: join(dir, `handover-${stamp}.md`),
    transcript: join(dir, `transcript-${stamp}.md`),
    latest: join(dir, 'latest.md'),
  };
}

/**
 * Create .copass/ (owner-only) with a `.gitignore` of `*`, so conversation
 * text and diffs are never committed. A repository could commit .copass as a
 * symlink to make copass overwrite files elsewhere — refuse that.
 *
 * @param {ReturnType<typeof handoverPaths>} paths
 */
export function prepareStore(paths) {
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(paths.dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${paths.dir} is a symlink or not a directory — refusing to write there`);
  const ignore = join(paths.dir, '.gitignore');
  if (!existsSync(ignore)) writeSafe(ignore, '# copass hand-overs contain conversation text and diffs — never commit them.\n*\n');
}

/** Write through a temp file and rename: rename replaces a planted symlink instead of following it. */
function writeSafe(path, content) {
  const tmp = `${path}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}

/** Delete all but the newest KEEP files of one kind. Timestamps sort lexically. */
function prune(dir, prefix) {
  const old = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.startsWith(prefix) && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort()
    .reverse()
    .slice(KEEP);
  for (const f of old) rmSync(join(dir, f), { force: true });
}

/**
 * Write the hand-over, its transcript and latest.md into a prepared store.
 *
 * @param {ReturnType<typeof handoverPaths>} paths
 * @param {string} handover
 * @param {string} transcript
 */
export function writeHandover(paths, handover, transcript) {
  prepareStore(paths);
  writeSafe(paths.transcript, transcript);
  writeSafe(paths.handover, handover);
  writeSafe(paths.latest, handover);
  prune(paths.dir, 'handover-');
  prune(paths.dir, 'transcript-');
}

/**
 * Copy text to the system clipboard.
 *
 * @param {string} text
 * @returns {string|null}  the tool used, or null when none worked
 */
export function copyToClipboard(text) {
  const tools =
    process.platform === 'darwin'
      ? [['pbcopy', []]]
      : process.platform === 'win32'
        ? [['clip', []]]
        : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']], ['clip.exe', []]];
  // pbcopy decodes its input with the locale; without one it mangles UTF-8.
  const env = { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8' };
  for (const [cmd, args] of tools) {
    try {
      execFileSync(cmd, args, { input: text, env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 });
      return cmd;
    } catch {
      // try the next tool
    }
  }
  return null;
}

/**
 * The only session ids copass puts into a marker or passes to an agent's resume
 * command: UUIDs, OpenCode's `ses_...`. Such an id can never start with `-` and
 * be taken for an option.
 */
export const SESSION_ID = /^[A-Za-z0-9][\w.:-]{0,199}$/;

const AGENT_NAME = /^[a-z][a-z0-9-]*$/;
const PROBE_ID = '00000000-0000-4000-8000-000000000000';

/** The short first prompt for a launched agent; the hand-over itself stays in the file. */
export function pointerPrompt(source, { resume = false } = {}) {
  const marker =
    typeof source?.agent === 'string' &&
    typeof source?.sessionId === 'string' &&
    AGENT_NAME.test(source.agent) &&
    SESSION_ID.test(source.sessionId)
      ? `[copass: ${source.agent} session ${source.sessionId}] `
      : '';
  const text = resume
    ? 'You are back in this session. While you were away I worked with another agent: read .copass/latest.md (the hand-over copass just wrote; it covers only that time) and follow its instruction section.'
    : 'Continue my coding session from another agent: read .copass/latest.md (the hand-over copass just wrote) and follow its instruction section.';
  return marker + text;
}

const HEADER_MARKER = /^\s*\[copass: ([a-z][a-z0-9-]*) session ([A-Za-z0-9][\w.:-]{0,199})\]/;
const HANDOVER_TAG = /<handover-[0-9a-f]{8}(?=[ \t>])[^>\n]*>/;
const SESSION_ATTR = /[ \t]session="([^"]*)"/;

/**
 * Which agent session a piece of text was received in: a leading pointer
 * marker, else the first hand-over document tag. Quoted markers or tags
 * inside a pasted hand-over do not count.
 */
export function parseHandoverMark(text) {
  const s = String(text ?? '');
  const marked = HEADER_MARKER.exec(s);
  if (marked) return { agent: marked[1], sessionId: marked[2] };
  const tagged = HANDOVER_TAG.exec(s);
  if (!tagged) return null;
  const session = SESSION_ATTR.exec(tagged[0])?.[1];
  if (typeof session !== 'string' || !SESSION_ID.test(session)) return null;
  return { agent: null, sessionId: session };
}

/** True when the agent can be started from the command line with a first prompt. */
export function canLaunch(adapter, ctx) {
  return typeof adapter?.launch === 'function' && Boolean(adapter.launch(pointerPrompt(), ctx));
}

/** True when the agent can reopen an existing session with a first prompt. */
export function canResume(adapter, ctx) {
  return typeof adapter?.resumeLaunch === 'function' && Boolean(adapter.resumeLaunch(PROBE_ID, pointerPrompt(), ctx));
}

/**
 * Start the target agent in the project directory, interactively, and wait for it.
 * Starts through prepareSpawn, so Windows .cmd/.bat shims run via cmd.exe with escaped arguments.
 * Ctrl-C belongs to the agent while it runs, so copass ignores SIGINT meanwhile.
 */
function runCommand(command, projectDir, ctx) {
  const [bin, args] = command;
  const plan = prepareSpawn(bin, args, { platform: ctx?.platform ?? process.platform, env: ctx?.env ?? process.env });
  if (plan.error) return { error: plan.error, bin };
  const ignore = () => {};
  process.on('SIGINT', ignore);
  try {
    const result = spawnSync(plan.file, plan.args, { cwd: projectDir, stdio: 'inherit', ...plan.options });
    if (result.error) {
      return { error: result.error.code === 'ENOENT' ? 'not installed or not on PATH' : result.error.message, bin };
    }
    return { status: result.status ?? 1 };
  } finally {
    process.off('SIGINT', ignore);
  }
}

/**
 * Start the target agent fresh with a first prompt and wait for it.
 *
 * @param {{ launch: (prompt: string, ctx?: object) => [string, string[]]|null }} adapter
 * @param {string} projectDir
 * @param {import('../agents/index.js').Context} [ctx]
 * @param {{ agent?: string, sessionId?: string }} [source]  the handed-over session's meta
 * @returns {{ status: number } | { error: string, bin?: string }}
 */
export function launchAgent(adapter, projectDir, ctx, source) {
  const command = adapter.launch(pointerPrompt(source), ctx);
  if (!command) return { error: 'cannot start with a first prompt' };
  return runCommand(command, projectDir, ctx);
}

/**
 * Reopen the target agent's own session with a first prompt and wait for it.
 *
 * @param {{ resumeLaunch?: (id: string, prompt: string, ctx?: object) => [string, string[]]|null }} adapter
 * @param {string} sessionId
 * @param {string} projectDir
 * @param {import('../agents/index.js').Context} [ctx]
 * @param {{ agent?: string, sessionId?: string }} [source]  the handed-over session's meta
 * @returns {{ status: number } | { error: string, bin?: string }}
 */
export function resumeAgent(adapter, sessionId, projectDir, ctx, source) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { error: 'unusable session id' };
  const command =
    typeof adapter?.resumeLaunch === 'function'
      ? adapter.resumeLaunch(sessionId, pointerPrompt(source, { resume: true }), ctx)
      : null;
  if (!command) return { error: 'cannot reopen a session with a first prompt' };
  return runCommand(command, projectDir, ctx);
}
