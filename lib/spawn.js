/**
 * spawn.js — how copass starts an agent on Windows.
 *
 * npm installs CLI agents as .cmd shims and Node refuses to spawn .cmd/.bat
 * without a shell, so on win32 this module resolves the command through PATH
 * and PATHEXT and, for .cmd/.bat, builds a cmd.exe command line with escaped
 * arguments. The escaping follows cross-spawn's lib/util/escape.js and
 * lib/parse.js (MIT). All path handling uses path.win32 so the logic is the
 * same when unit-tested on other platforms; non-Windows behaviour is unchanged.
 */

import { statSync } from 'node:fs';
import { win32 } from 'node:path';

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const SUPPORTED = new Set(['.com', '.exe', '.bat', '.cmd']);
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** Case-insensitive environment lookup (Windows usually spells it Path). */
function envGet(env, name) {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env ?? {})) {
    if (key.toLowerCase() === wanted) return env[key];
  }
  return undefined;
}

function defaultIsFile(path) {
  try {
    return !statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve a command name to an absolute .com/.exe/.bat/.cmd path on Windows.
 * Relative PATH entries and the current directory are never searched.
 */
export function resolveWindowsCommand(bin, env = process.env, isFile = defaultIsFile) {
  const pathValue = envGet(env, 'PATH') ?? '';
  const rawExts = (envGet(env, 'PATHEXT') ?? '').split(';').map((e) => e.trim().toLowerCase()).filter((e) => SUPPORTED.has(e));
  const exts = rawExts.length > 0 ? rawExts : DEFAULT_PATHEXT.split(';').map((e) => e.toLowerCase());

  const names = [];
  if (SUPPORTED.has(win32.extname(bin).toLowerCase())) names.push(bin);
  for (const ext of exts) names.push(bin + ext);

  if (win32.isAbsolute(bin)) {
    for (const name of names) {
      if (isFile(name)) return name;
    }
    return null;
  }
  if (bin.includes('\\') || bin.includes('/')) return null;

  for (const rawDir of pathValue.split(';')) {
    let dir = rawDir.trim();
    if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) dir = dir.slice(1, -1);
    if (!dir || !win32.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = win32.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Escape cmd.exe metacharacters in a command path. */
export function escapeCmdCommand(path) {
  return path.replace(CMD_META, '^$1');
}

/** Escape one argument for a cmd.exe command line, with double escaping for shims that forward %*. */
export function escapeCmdArgument(arg, doubleEscape) {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  escaped = escaped.replace(/(\\*)$/, '$1$1');
  escaped = `"${escaped}"`;
  escaped = escaped.replace(CMD_META, '^$1');
  if (doubleEscape) escaped = escaped.replace(CMD_META, '^$1');
  return escaped;
}

function cmdComspec(env) {
  const comspec = envGet(env, 'ComSpec');
  if (comspec && win32.isAbsolute(comspec)) return comspec;
  const systemRoot = envGet(env, 'SystemRoot');
  if (systemRoot) return win32.join(systemRoot, 'System32', 'cmd.exe');
  return 'cmd.exe';
}

/**
 * Plan a spawn: unchanged off Windows; on Windows resolve the shim and wrap
 * .cmd/.bat in cmd.exe with escaped arguments.
 */
export function prepareSpawn(bin, args, { platform = process.platform, env = process.env, isFile } = {}) {
  if (platform !== 'win32') return { file: bin, args, options: {} };

  const resolved = resolveWindowsCommand(bin, env, isFile);
  if (!resolved) return { error: 'not installed or not on PATH' };

  const ext = win32.extname(resolved).toLowerCase();
  if (ext === '.exe' || ext === '.com') return { file: resolved, args, options: {} };

  if (args.some((a) => /[\r\n]/.test(a))) return { error: 'cmd.exe cannot pass a line break in an argument' };

  const line = [escapeCmdCommand(win32.normalize(resolved)), ...args.map((a) => escapeCmdArgument(a, true))].join(' ');
  return {
    file: cmdComspec(env),
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}
