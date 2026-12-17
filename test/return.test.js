import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assemble } from '../lib/assemble.js';
import { pointerPrompt } from '../lib/output.js';
import { chooseReturn, returnCut } from '../lib/relay.js';

const T = Date.UTC(2026, 11, 17, 9, 0);
const at = (min) => T + min * 60_000;

const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const X1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const cand = (agent, id, lastActivity, extra = {}) => ({ agent, id, lastActivity, score: 3, ...extra });

test('chooseReturn: no resumable target session falls back to no-session', () => {
  const source = { agent: 'claude-code', sessionId: C1, lastActivity: at(20) };
  assert.deepEqual(chooseReturn({ target: 'codex', candidates: [], source }), { fallback: 'no-session' });

  const candidates = [
    cand('claude-code', C1, at(10)),
    cand('codex', 'background', at(10), { background: true }),
    cand('codex', 'subdir', at(10), { score: 2 }),
  ];
  assert.deepEqual(chooseReturn({ target: 'codex', candidates, source }), { fallback: 'no-session' });
});

test("chooseReturn: target's newest session at or after the source is target-newer", () => {
  const older = cand('codex', X1, at(15));
  const newest = cand('codex', X1, at(20));
  const source = { agent: 'claude-code', sessionId: C1, lastActivity: at(20) };
  const result = chooseReturn({ target: 'codex', candidates: [older, newest], source });
  assert.equal(result.fallback, 'target-newer');
  assert.equal(result.resume, newest);

  const equal = chooseReturn({ target: 'codex', candidates: [newest], source });
  assert.equal(equal.fallback, 'target-newer', 'equal last activity counts as target-newer');
  assert.equal(equal.resume, newest);
});

test('chooseReturn: background and score < 3 target sessions are never resumed', () => {
  const eligible = cand('codex', X1, at(10));
  const source = { agent: 'claude-code', sessionId: C1, lastActivity: at(20) };
  const candidates = [
    cand('codex', 'background', at(31), { background: true }),
    cand('codex', 'subdir', at(30), { score: 2 }),
    eligible,
  ];
  const result = chooseReturn({ target: 'codex', candidates, source });
  assert.equal(result.fallback, undefined);
  assert.equal(result.resume, eligible);
  assert.deepEqual(result.others, [
    { agent: 'codex', id: 'background', lastActivity: at(31) },
    { agent: 'codex', id: 'subdir', lastActivity: at(30) },
  ]);
});

test('chooseReturn: others exclude source and resume, are newer than resume, newest first, at most 5', () => {
  const resume = cand('claude-code', C1, at(10));
  const sourceCandidate = cand('codex', X1, at(30));
  const source = { agent: 'codex', sessionId: X1, lastActivity: at(30) };
  const extras = Array.from({ length: 7 }, (_, i) => cand('codex', `s${i}`, at(11 + i)));
  const otherAgent = cand('gemini-cli', 'g1', at(25));
  const targetBackground = cand('claude-code', 'bg-target', at(20), { background: true });
  const old = cand('codex', 'old', at(10)); // not newer than resume
  const below = cand('codex', 'below', at(9));
  const candidates = [resume, sourceCandidate, old, below, otherAgent, targetBackground, ...extras];

  const result = chooseReturn({ target: 'claude-code', candidates, source });
  assert.equal(result.resume, resume);
  const expected = [otherAgent, targetBackground, ...extras]
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .slice(0, 5)
    .map(({ agent, id, lastActivity }) => ({ agent, id, lastActivity }));
  assert.deepEqual(result.others, expected);
  assert.equal(result.others.length, 5);
  assert.ok(result.others.every((o) => o.lastActivity > resume.lastActivity));
  assert.ok(!result.others.some((o) => o.id === source.sessionId || o.id === resume.id));
});

test('returnCut: launch marker, pasted hand-over, ignores queued/quoted/other sessions, last match wins', () => {
  const source = { agent: 'claude-code', sessionId: C1 };
  const launch = pointerPrompt(source);

  assert.equal(returnCut([{ kind: 'prompt', text: launch, ts: at(1) }], source), at(1));

  const pasted = `<handover-12ab34cd version="2" from="Codex" session="${C1}">\n<task-12ab34cd>work</task-12ab34cd>`;
  assert.equal(returnCut([{ kind: 'prompt', text: pasted, ts: at(2) }], source), at(2));

  assert.equal(returnCut([{ kind: 'prompt', text: launch, source: 'queued', ts: at(3) }], source), null);
  assert.equal(returnCut([{ kind: 'prompt', text: `please read ${launch}`, ts: at(4) }], source), null);

  const otherSession = { agent: 'claude-code', sessionId: X1 };
  assert.equal(returnCut([{ kind: 'prompt', text: pointerPrompt(otherSession), ts: at(5) }], source), null);
  assert.equal(
    returnCut([{ kind: 'prompt', text: pointerPrompt({ agent: 'codex', sessionId: C1 }), ts: at(6) }], source),
    null,
    'a launch marker naming another agent is ignored',
  );

  const events = [
    { kind: 'prompt', text: launch, ts: at(7) },
    { kind: 'prompt', text: 'unrelated', ts: at(8) },
    { kind: 'prompt', text: launch, ts: at(9) },
    { kind: 'prompt', text: launch, source: 'draft', ts: at(10) },
    { kind: 'prompt', text: pointerPrompt(otherSession), ts: at(11) },
  ];
  assert.equal(returnCut(events, source), at(9));
});

test('four-round return example: each return reopens the target and cuts at its last hand-over of the source', () => {
  const t0 = at(0);
  const t1 = at(5);
  const t2 = at(10);
  const t3 = at(15);
  const t4 = at(20);

  const metaOf = (agent, sessionId, events) => ({
    agent,
    sessionId,
    startedAt: events[0]?.ts,
    lastActivity: events.at(-1)?.ts,
  });
  const candidateOf = (agent, sessionId, events) => ({
    agent,
    id: sessionId,
    lastActivity: events.at(-1).ts,
    score: 3,
  });
  const baseline = (agent, sessionId) => {
    const events = [];
    return {
      events,
      meta: () => metaOf(agent, sessionId, events),
      candidate: () => candidateOf(agent, sessionId, events),
    };
  };

  const c1 = baseline('claude-code', C1);
  const x1 = baseline('codex', X1);

  // C1 runs t0-t1.
  const c1InitialPrompt = 'C1: build the parser';
  c1.events.push(
    { kind: 'prompt', text: c1InitialPrompt, ts: t0 },
    { kind: 'reply', text: 'C1: parser started', ts: at(1) },
    { kind: 'tool', tool: 'Edit', action: 'edit', target: 'parser.js', ok: true, ts: at(4) },
  );

  // --to codex starts X1 at t1; its first prompt carries C1's marker.
  const x1LaunchPrompt = pointerPrompt(c1.meta());
  x1.events.push(
    { kind: 'prompt', text: x1LaunchPrompt, ts: t1 },
    { kind: 'reply', text: 'X1: reading parser', ts: at(6) },
    { kind: 'tool', tool: 'Bash', action: 'command', target: 'node --test', ok: true, ts: at(7) },
    { kind: 'reply', text: 'X1: done', ts: at(9) },
  );

  // Round 2: --return --to claude-code. X1 is the source; C1 is resumed at t2.
  const round2 = chooseReturn({
    target: 'claude-code',
    candidates: [c1.candidate(), x1.candidate()],
    source: x1.meta(),
  });
  assert.ok(!round2.fallback);
  assert.equal(round2.resume.id, C1);
  assert.equal(round2.resume.agent, 'claude-code');
  const since2 = returnCut(c1.events, x1.meta());
  assert.equal(since2, null, 'C1 never received a hand-over of X1, so the whole of X1 goes over');

  // C1 is resumed at t2 with X1's marker (resume form) and runs until t3.
  const c1ResumePrompt = pointerPrompt(x1.meta(), { resume: true });
  c1.events.push(
    { kind: 'prompt', text: c1ResumePrompt, ts: t2 },
    { kind: 'reply', text: 'C1: back and continuing', ts: at(11) },
    { kind: 'tool', tool: 'Edit', action: 'edit', target: 'parser.js', ok: true, ts: at(12) },
  );

  // Round 3: --return --to codex. C1 is the source; X1 is resumed at t3.
  const round3 = chooseReturn({
    target: 'codex',
    candidates: [x1.candidate(), c1.candidate()],
    source: c1.meta(),
  });
  assert.ok(!round3.fallback);
  assert.equal(round3.resume.id, X1);
  assert.equal(round3.resume.agent, 'codex');
  const since3 = returnCut(x1.events, c1.meta());
  assert.equal(since3, t1, 'X1 last received C1 at its first prompt, t1');
  const c1Window = assemble(c1.meta(), c1.events, { since: since3 });
  assert.equal(c1Window.first.text, c1ResumePrompt);
  assert.equal(c1Window.first.ts, t2);
  assert.ok(!c1Window.prompts.some((p) => p.text === c1InitialPrompt), "C1's t0-t1 prompts are outside the window");
  assert.equal(c1Window.prompts.length, 1);

  // X1 is resumed at t3 with C1's marker (resume form) and runs until t4.
  const x1ResumePrompt = pointerPrompt(c1.meta(), { resume: true });
  x1.events.push(
    { kind: 'prompt', text: x1ResumePrompt, ts: t3 },
    { kind: 'reply', text: 'X1: caught up', ts: at(16) },
  );

  // Round 4: --return --to claude-code. X1 is the source; C1 is resumed at its t2 cut.
  const round4 = chooseReturn({
    target: 'claude-code',
    candidates: [c1.candidate(), x1.candidate()],
    source: x1.meta(),
  });
  assert.ok(!round4.fallback);
  assert.equal(round4.resume.id, C1);
  assert.equal(round4.resume.agent, 'claude-code');
  const since4 = returnCut(c1.events, x1.meta());
  assert.equal(since4, t2, "since is the time of C1's t2 resume prompt");
  const x1Window = assemble(x1.meta(), x1.events, { since: since4 });
  assert.equal(x1Window.first.text, x1ResumePrompt);
  assert.equal(x1Window.first.ts, t3);
  assert.equal(x1Window.prompts.length, 1);
});
