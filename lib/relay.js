/**
 * relay.js — find the session to hand over and build the hand-over.
 */

import { homedir } from 'node:os';
import { relative } from 'node:path';

import { ADAPTERS, adapterByName } from '../agents/index.js';
import { assemble } from './assemble.js';
import { gitState } from './git.js';
import { handoverPaths, parseHandoverMark, prepareStore } from './output.js';
import { redact, redactEvents } from './redact.js';
import { renderHandover } from './render.js';
import { renderTranscript } from './transcript.js';

const MAX_LOAD_ATTEMPTS = 10;
const EXACT_MATCH_WINDOW = 24 * 60 * 60 * 1000;

/** @returns {import('../agents/index.js').Context} */
export function defaultContext() {
  return { env: process.env, home: homedir(), platform: process.platform, now: Date.now() };
}

function debug(...args) {
  if (process.env.COPASS_DEBUG) console.error('[copass]', ...args);
}

/**
 * Every session that belongs to the project, best candidate first:
 * interactive before background, then most recent activity, then closest match.
 *
 * @param {import('./project.js').Project} project
 * @param {{ from?: string, exclude?: string[], includeSelf?: boolean }} options
 * @param {import('../agents/index.js').Context} ctx
 */
export async function findCandidates(project, { from, exclude = [], includeSelf = false } = {}, ctx = defaultContext()) {
  const adapters = from ? [adapterByName(from)].filter(Boolean) : ADAPTERS.filter((a) => !exclude.includes(a.name));
  const lists = await Promise.all(
    adapters.map(async (a) => {
      const started = performance.now();
      try {
        const found = await a.findSessions(project, ctx);
        debug(`${a.name}: ${found.length} session(s) in ${Math.round(performance.now() - started)} ms`);
        return found.map((c) => ({ ...c, agent: a.name, id: String(c.id) }));
      } catch (err) {
        debug(`${a.name} failed:`, err);
        return [];
      }
    }),
  );
  const found = lists.flat().filter((c) => c.score > 0 && Number.isFinite(c.lastActivity) && (includeSelf || !c.current));
  // A session that ran in exactly this directory (or worktree) wins over a newer one from
  // a subfolder or another worktree — unless it is a day older than the newest session.
  const newest = Math.max(0, ...found.map((c) => c.lastActivity));
  const preferred = (c) => c.score === 3 && newest - c.lastActivity < EXACT_MATCH_WINDOW;
  return found.sort(
    (a, b) =>
      Number(Boolean(a.background)) - Number(Boolean(b.background)) ||
      Number(preferred(b)) - Number(preferred(a)) ||
      b.lastActivity - a.lastActivity ||
      b.score - a.score,
  );
}

/**
 * Load candidates in order until one holds a real conversation. Secrets are
 * redacted from the events right away, before anything gets clipped.
 *
 * @param {Awaited<ReturnType<typeof findCandidates>>} candidates
 * @param {import('../agents/index.js').Context} ctx
 * @param {{ redact?: boolean }} [options]
 */
export async function pickSession(candidates, ctx = defaultContext(), { redact: scrub = true } = {}) {
  for (const candidate of candidates.slice(0, MAX_LOAD_ATTEMPTS)) {
    const adapter = adapterByName(candidate.agent);
    try {
      const loaded = await adapter.loadSession(candidate, ctx);
      const { events, count } = scrub ? redactEvents(loaded.events ?? []) : { events: loaded.events ?? [], count: 0 };
      const meta = {
        ...loaded.meta,
        agent: candidate.agent,
        sessionId: String(loaded.meta?.sessionId ?? candidate.id),
        lastActivity: loaded.meta?.lastActivity ?? candidate.lastActivity,
      };
      const session = assemble(meta, events);
      if (session.prompts.length) return { session, adapter, candidate, redactions: count };
      debug(`${candidate.agent} ${candidate.id}: no prompts, skipping`);
    } catch (err) {
      debug(`${candidate.agent} ${candidate.id} failed to load:`, err);
    }
  }
  return null;
}

/**
 * Which target session a --return should reopen: the newest resumable session
 * of the target agent for this project (same directory, interactive). Pure.
 *
 * @param {{ target: string, candidates: Array<import('../agents/index.js').Candidate>, source: import('./assemble.js').SessionMeta }} options
 * @returns {{ fallback: 'no-session' } | { fallback: 'target-newer', resume: object } | { resume: object, others: Array<{ agent: string, id: string, lastActivity: number }> }}
 */
export function chooseReturn({ target, candidates, source }) {
  const resumable = candidates.filter((c) => c.agent === target && c.score === 3 && !c.background);
  if (!resumable.length) return { fallback: 'no-session' };
  const resume = resumable.reduce((newest, c) => (c.lastActivity > newest.lastActivity ? c : newest));
  if (resume.lastActivity >= source.lastActivity) return { fallback: 'target-newer', resume };
  const isSource = (c) => c.agent === source.agent && String(c.id) === String(source.sessionId);
  const isResume = (c) => c.agent === resume.agent && String(c.id) === String(resume.id);
  const others = candidates
    .filter((c) => !isSource(c) && !isResume(c) && c.lastActivity > resume.lastActivity)
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .slice(0, 5)
    .map(({ agent, id, lastActivity }) => ({ agent, id, lastActivity }));
  return { resume, others };
}

/**
 * When the target's own log last received a copass hand-over of `source`: a
 * genuine prompt carrying the launch marker or a pasted hand-over tag naming
 * the source session. Pure; null when it never did.
 *
 * @param {Array<import('./assemble.js').Event>} targetEvents
 * @param {{ agent: string, sessionId: string }} source
 * @returns {number|null}
 */
export function returnCut(targetEvents, source) {
  const events = Array.isArray(targetEvents) ? targetEvents : [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || e.kind !== 'prompt' || e.source) continue;
    const mark = parseHandoverMark(e.text);
    if (!mark || mark.sessionId !== source.sessionId) continue;
    if (mark.agent && mark.agent !== source.agent) continue;
    return e.ts ?? null;
  }
  return null;
}

/**
 * Find the target session to reopen for a --return and compute the hand-over
 * cut from its own log. Never writes to an agent store.
 *
 * @param {import('./project.js').Project} project
 * @param {string} target
 * @param {{ session: import('./assemble.js').Session }} picked
 * @param {Array<import('../agents/index.js').Candidate>} candidates
 * @param {import('../agents/index.js').Context} [ctx]
 */
export async function findReturn(project, target, picked, candidates, ctx = defaultContext()) {
  const targetCandidates = await findCandidates(project, { from: target }, ctx);
  const seen = new Set();
  const all = [];
  for (const c of [...candidates, ...targetCandidates]) {
    const key = `${c.agent}\0${c.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    all.push(c);
  }
  const chosen = chooseReturn({ target, candidates: all, source: picked.session.meta });
  if (chosen.fallback === 'no-session') return chosen;
  const { resume } = chosen;
  const adapter = adapterByName(resume.agent ?? target);
  let loaded;
  try {
    loaded = await adapter.loadSession(resume, ctx);
  } catch {
    return { fallback: 'unreadable', resume };
  }
  if (!loaded || typeof loaded !== 'object') return { fallback: 'unreadable', resume };
  const loadedMeta = {
    ...(loaded.meta ?? {}),
    agent: resume.agent ?? target,
    sessionId: String(loaded.meta?.sessionId ?? resume.id),
    lastActivity: loaded.meta?.lastActivity ?? resume.lastActivity,
  };
  const resumeCommand = loaded.meta?.resumeCommand;
  if (chosen.fallback === 'target-newer') return { fallback: 'target-newer', resume, resumeCommand };
  const loadedSession = assemble(loadedMeta, loaded.events ?? []);
  const since = returnCut(loadedSession.events, picked.session.meta);
  if (since !== null && !picked.session.events.some((e) => e.ts > since)) {
    return { fallback: 'nothing-new', resume };
  }
  const others = chosen.others.map(({ agent, id, lastActivity }) => ({
    label: adapterByName(agent)?.label ?? agent,
    id,
    lastActivity,
  }));
  return { resume, since, others, resumeCommand };
}

/**
 * Render the hand-over and transcript for a picked session. Nothing is
 * written yet, but the .copass/ store is prepared so the hand-over only
 * points at a transcript that can actually be saved.
 *
 * @param {{ session: import('./assemble.js').Session, adapter: { label: string }, redactions?: number }} picked
 * @param {import('./project.js').Project} project
 * @param {{ budget?: number, goal?: string, redact?: boolean, now?: number, dryRun?: boolean, resume?: { label: string, sessionId: string, since: number|null, others?: Array<{ label: string, id: string, lastActivity: number }> }, recalled?: { query: string, hits: object[], text: string } }} options
 *   dryRun: render only — do not create .copass/ (previews, evaluation)
 *   resume: for --return — the target session and how much of the source it has not seen
 *   recalled: for --recall — passages recalled from earlier sessions
 */
export function buildHandover({ session, adapter, redactions = 0 }, project, { budget, goal, redact: scrub = true, now = Date.now(), dryRun = false, resume, recalled } = {}) {
  const paths = handoverPaths(project.dir, now);
  let storeError = null;
  if (!dryRun) {
    try {
      prepareStore(paths);
    } catch (err) {
      storeError = err;
    }
  }
  const rendered = resume && resume.since !== null && resume.since !== undefined
    ? assemble(session.meta, session.events, { since: resume.since })
    : session;
  const git = gitState(project.dir, { since: resume?.since ?? session.meta.startedAt });
  const handover = renderHandover(rendered, git, {
    label: adapter.label,
    projectDir: project.dir,
    transcriptPath: storeError ? undefined : relative(project.dir, paths.transcript),
    goal,
    budget,
    now,
    resume,
    recalled,
  });
  const transcript = renderTranscript(session, adapter.label);
  if (!scrub) return { paths, handover, transcript, redactions: 0, git, storeError, session: rendered };
  // Events were redacted on load; this pass catches the git diff and metadata.
  const h = redact(handover);
  const t = redact(transcript);
  return { paths, handover: h.text, transcript: t.text, redactions: redactions + h.count, git, storeError, session: rendered };
}
