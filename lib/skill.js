/**
 * skill.js — an Agent Skill that lets the receiving agent pull the hand-over
 * itself ("continue where I left off"), so nothing has to be pasted.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { AGENT_NAMES } from '../agents/index.js';

// [skills directory, agent home that must exist (null = always)], relative to $HOME.
const TARGETS = [
  ['.claude/skills', '.claude'], // Claude Code
  ['.agents/skills', null], // shared location: Codex, Cursor, Antigravity, Gemini CLI, VS Code…
  ['.copilot/skills', '.copilot'], // GitHub Copilot CLI
  ['.factory/skills', '.factory'], // Factory Droid
  ['.qwen/skills', '.qwen'], // Qwen Code
  ['.hermes/skills', '.hermes'], // Hermes Agent
];

/**
 * Determine the CLI command to embed in the generated skill.
 *
 * @param {{ argv1?: string, root?: string, pkgName?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {string}
 */
export function resolveSkillCommand({ argv1 = '', root = '', pkgName = '@necmikural/copass', env = {} } = {}) {
  if (env.npm_command === 'exec' || /[/\\](_npx|dlx)[/\\]/.test(argv1) || /[/\\](_npx|dlx)[/\\]/.test(root)) {
    return `npx -y ${pkgName}`;
  }
  if (basename(argv1) === 'copass') return 'copass';
  return `node "${join(root, 'index.js')}"`;
}

/** @param {string} command  how to run copass, e.g. `copass` or `node "/path/index.js"` */
export function skillMarkdown(command) {
  return `---
name: copass
description: Continue a coding session that was started in another AI coding agent (Claude Code, Codex, Antigravity, GitHub Copilot, Cline, Gemini CLI, Cursor, OpenCode, pi…), or recall earlier decisions from past sessions. Use when the user says "continue where we left off", "pick up from Claude/Codex", "kaldığımız yerden devam et", "the other agent ran out of quota/limit", asks why something was decided, or mentions copass or a hand-over.
---

# copass — continue or recall from another agent

copass reads the other agents' local session logs (no network, no tokens) and is read-only. It builds hand-overs for unfinished work and searches past sessions for earlier decisions.

## Continue an unfinished session

1. In the project directory, run:

   \`\`\`sh
   ${command} relay --stdout --no-copy --exclude <you>
   \`\`\`

   Replace \`<you>\` with your own agent so copass does not hand your fresh session back to you: ${AGENT_NAMES.join(', ')}.
   If the user named the agent or session to continue from, add \`--from <agent>\` or \`--session <id>\` (\`${command} list\` shows them).
   If copass is connected as an MCP server, call the \`handover\` tool with the same filters instead.
2. Read the hand-over it prints and follow its \`<instruction>\` section.
3. For exact code, commands or error messages, search the transcript file named in \`<pointers>\` instead of guessing.

## Recall past decisions and investigate earlier sessions

Use these when the user asks why something was decided, what another agent tried, or where a change came from:

\`\`\`sh
${command} recall "<query>"
${command} recall "<query>" --channel reply
${command} get <session> --from 0 --to 20
${command} scan "<literal>" <session>
${command} sketch <session>
\`\`\`

Add \`--channel reply\` to recall to filter out noisy tool output and focus on assistant replies.
If copass is connected as an MCP server, use the \`recall\`, \`get\`, \`scan\`, \`sketch\`, \`sessions\` and \`status\` tools instead. Memory is pulled on demand, never pushed.
`;
}

/**
 * Write the skill for every agent present in `home`.
 *
 * @param {string} home
 * @param {string} command
 * @returns {string[]} files written
 */
export function installSkill(home, command) {
  const written = [];
  for (const [dir, requires] of TARGETS) {
    if (requires && !existsSync(join(home, requires))) continue;
    const target = join(home, dir, 'copass');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'SKILL.md'), skillMarkdown(command));
    written.push(join(target, 'SKILL.md'));
  }
  return written;
}
