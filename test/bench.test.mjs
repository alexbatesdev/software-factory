import { test } from 'node:test';
import assert from 'node:assert/strict';
import { corpusCandidates, selectCorpus } from '../core/bench.mjs';

// Evolution phase 1 step 5: fixed review inputs from the board's own history, split so tuning never sees eval cases.
const PR = 'https://github.com/acme-org/app/pull/', H = c => c.repeat(40);
const rec = (id, o) => ({ id, title: `t ${id}`, criteria: [{ id: 'AC1', text: 'does x' }], phase: 'done', links: { pr: `${PR}${id.slice(2)}` }, findings: [], reviews: [], ...o });
const state = { work: {
  // A human found a defect after our clean review, and it was fixed red-first: a confirmed miss.
  'W-1': rec('W-1', { reviews: [{ head: H('a'), by: 'sbx: s internal-review', result: 'clean', at: '2026-11-01T00:00:00Z', link: '/r1.md' }],
    findings: [{ id: 'F1', text: '1 new unresolved review thread(s): bob https://x/1', status: 'resolved', note: 'e8f4468 (W-1 R4): red-first with bob\'s repro.', source: { type: 'threads', at: '2026-11-02T00:00:00Z' } }] }),
  // Feedback after a clean review that needed nothing: not a miss.
  'W-2': rec('W-2', { reviews: [{ head: H('b'), by: 'sbx: s internal-review', result: 'clean', at: '2026-11-01T00:00:00Z' }],
    findings: [{ id: 'F1', text: 'comment', status: 'accepted', note: 'Nothing to fix or answer.', source: { type: 'comments', at: '2026-11-02T00:00:00Z' } }] }),
  // Our review found defects that a later round fixed.
  'W-3': rec('W-3', { reviews: [{ head: H('c'), by: 'sbx: s internal-review', result: 'findings', at: '2026-11-03T00:00:00Z', link: '/r3.md' }, { head: H('d'), by: 'sbx: s internal-review', result: 'clean', at: '2026-11-04T00:00:00Z' }],
    findings: [{ id: 'F1', text: 'nil crash in X', severity: 'high', status: 'resolved', reviewHead: H('c') }] }),
  // Merged after one clean review and no feedback: a clean case.
  'W-4': rec('W-4', { reviews: [{ head: H('e'), by: 'sbx: s internal-review', result: 'clean', at: '2026-11-05T00:00:00Z' }] }),
  // Not merged: not a clean case.
  'W-5': rec('W-5', { phase: 'review', reviews: [{ head: H('f'), by: 'sbx: s internal-review', result: 'clean', at: '2026-11-05T00:00:00Z' }] }),
} };

test('candidates are confirmed misses, fixed findings and clean merged reviews, each pinned to the reviewed head', () => {
  const c = corpusCandidates(state);
  assert.deepEqual(c.miss.map(x => [x.work, x.head, x.expected[0].confirmedBy]), [['W-1', H('a'), 'e8f4468']]);
  assert.deepEqual(c.defect.map(x => [x.work, x.head, x.expected[0].text]), [['W-3', H('c'), 'nil crash in X']]);
  assert.deepEqual(c.clean.map(x => [x.work, x.head]), [['W-4', H('e')]]);
  assert.deepEqual(c.miss[0].criteria, ['AC1: does x']);
  assert.equal(c.miss[0].repo, 'acme-org/app');
});

test('selection is stable, and every case is either eval or tune by its id alone', () => {
  const c = corpusCandidates(state), a = selectCorpus(c, { miss: 1, defect: 1, clean: 1 }), b = selectCorpus(c, { miss: 1, defect: 1, clean: 1 });
  assert.deepEqual(a, b);
  assert.equal(a.length, 3);
  for (const x of a) assert.ok(['eval', 'tune'].includes(x.split));
});

test('two findings on one reviewed head, or two records on one PR head, make one case', () => {
  const twice = { work: {
    'W-1': state.work['W-1'],
    'W-9': { ...state.work['W-1'], id: 'W-9', findings: [...state.work['W-1'].findings, { ...state.work['W-1'].findings[0], id: 'F2', note: 'abc1234: fixed, red-first' }] },
  } };
  const c = corpusCandidates(twice);
  assert.equal(c.miss.length, 1);
  assert.equal(c.miss[0].expected.length, 2);
});

test('the quality report counts reviews, retained evidence, manifests and unadjudicated escapes since a time', async () => {
  const { qualityReport } = await import('../core/bench.mjs');
  const s = { work: { 'W-1': state.work['W-1'], 'W-3': state.work['W-3'] },
    artifacts: { k: { work: 'W-3', head: H('c'), status: 'retained' } },
    manifests: { 'W-3/R1/1': { run: { work: 'W-3' } } } };
  s.work['W-3'] = { ...s.work['W-3'], assignments: [{ id: 'R1', status: 'started', history: [{ status: 'queued', at: '2026-11-03T00:00:00Z' }] }] };
  const r = qualityReport(s, '2026-11-01T00:00:00Z');
  assert.deepEqual(r.reviews, { total: 3, clean: 2, findings: 1, evidenceRetained: 1 });
  assert.deepEqual(r.runs, { started: 1, withManifest: 1 });
  assert.equal(r.escapesUnadjudicated, 1);
});

test("a job's progress notes are not new attempts: only each move into started is (W-807)", async () => {
  const { qualityReport } = await import('../core/bench.mjs');
  const { manifestsDue } = await import('../core/manifest.mjs');
  const { applyEvent } = await import('../core/work.mjs');
  let w = { id: 'W-9', title: 'x', phase: 'implementation', requests: [], updates: [], assignments: [{ id: 'R1', kind: 'implementation', owner: 'sbx: s', status: 'queued', version: 1, at: '2026-12-01T00:00:00Z', history: [] }] };
  const step = (stage, now, extra = {}) => { w = applyEvent(w, { type: 'progress', assignmentId: 'R1', expectedVersion: w.assignments[0].version, stage, text: stage, ...extra }, { now, by: 'sup: s' }).work; };
  step('started', '2026-12-01T01:00:00Z');
  step('working', '2026-12-01T02:00:00Z');
  step('working', '2026-12-01T03:00:00Z');
  step('blocked', '2026-12-01T04:00:00Z', { waitingOn: 'TB-1' });
  step('started', '2026-12-01T05:00:00Z');
  const st = { work: { 'W-9': w }, manifests: {}, artifacts: {} };
  assert.deepEqual(manifestsDue(st).map(d => d.key), ['W-9/R1/1', 'W-9/R1/2']);
  assert.equal(qualityReport(st, '2026-11-30T00:00:00Z').runs.started, 2);
});

test('an 8-digit task id in a note is not a fix commit', () => {
  const w = { work: { 'W-1': { ...state.work['W-1'], findings: [{ ...state.work['W-1'].findings[0], note: 'Answered on Teamwork 41073672.' }] } } };
  assert.equal(corpusCandidates(w).miss.length, 0);
});

// The baseline runs (Alex, 11-16): eval cases only, each case several times per reviewer, scored by hand.
const CORPUS = { cases: [
  { id: 'B-miss-W-1-aaaaaaa', kind: 'miss', split: 'eval', work: 'W-1', repo: 'acme-org/app', pr: `${PR}1`, head: H('a'), base: H('0'), title: 'Fix the export', criteria: ['AC1: exports all rows'],
    expected: [{ text: 'SECRET-ANSWER: nil crash when the sheet is empty', note: 'e8f4468: fixed', confirmedBy: 'e8f4468' }] },
  { id: 'B-clean-W-2-bbbbbbb', kind: 'clean', split: 'tune', work: 'W-2', repo: 'acme-org/app', pr: `${PR}2`, head: H('b'), base: H('1'), title: 't', criteria: [], expected: [] },
  { id: 'B-clean-W-3-ccccccc', kind: 'clean', split: 'eval', work: 'W-3', repo: 'acme-org/app', pr: `${PR}3`, head: H('c'), base: null, title: 't', criteria: [], expected: [] },
] };

test('the run plan holds eval cases with a pinned base only, each repeated per reviewer; tune cases never run', async () => {
  const { benchPlan } = await import('../core/bench.mjs');
  const plan = benchPlan(CORPUS, { repeats: 3, agents: ['claude', 'codex'] });
  assert.deepEqual(plan.map(j => `${j.case.id}/${j.agent}/${j.n}`), ['claude', 'codex'].flatMap(a => [1, 2, 3].map(n => `B-miss-W-1-aaaaaaa/${a}/${n}`)));
  assert.ok(plan.every(j => !/^w\d/i.test(j.dir)), "a worktree folder named like a record would be read as that record's (W-493)");
});

test("the review prompt pins base and head, forbids fixes and GitHub, and never carries the case's answer", async () => {
  const { reviewPrompt } = await import('../core/bench.mjs');
  for (const agent of ['claude', 'codex']) {
    const p = reviewPrompt(CORPUS.cases[0], agent, { goal: 'Exports must include every row.' });
    assert.ok(p.includes(H('a')) && p.includes(H('0')), agent);
    assert.match(p, /AC1: exports all rows/);
    assert.match(p, /Exports must include every row/);
    assert.match(p, /no edits/i); assert.match(p, /GitHub/);
    assert.doesNotMatch(p, /SECRET-ANSWER|e8f4468/, `${agent}: the expected findings leaked into the prompt`);
  }
  assert.match(reviewPrompt(CORPUS.cases[0], 'claude', {}), /internal-review/);
  assert.match(reviewPrompt(CORPUS.cases[0], 'codex', {}), /internal-review-codex\.md/);
});

test('the score sheet puts each case\'s expected findings beside every run\'s output, with blanks to fill by hand', async () => {
  const { scoreSheet } = await import('../core/bench.mjs');
  const runs = [{ case: 'B-miss-W-1-aaaaaaa', agent: 'claude', n: 1, status: 'ok', durationMs: 60000, output: 'reviewed aaaa: 1 findings\n- app/x.rb:3 nil crash' },
    { case: 'B-miss-W-1-aaaaaaa', agent: 'codex', n: 1, status: 'timeout', durationMs: 1800000, output: '' }];
  const md = scoreSheet(CORPUS, runs);
  assert.match(md, /B-miss-W-1-aaaaaaa/); assert.match(md, /SECRET-ANSWER/); assert.match(md, /Fix note: e8f4468: fixed/);
  assert.match(md, /claude #1.*ok.*1m/); assert.match(md, /codex #1.*timeout/);
  assert.match(md, /Expected found: ___/);
  assert.match(md, /history/i, 'the sheet says a reviewer could have read the fix commit on main');
});

test("a fixed internal-review finding recorded with only a note still gives the case an answer to score against (W-408)", () => {
  const s = { work: { 'W-8': rec('W-8', { reviews: [{ head: H('8'), by: 'sbx: s internal-review', result: 'findings', at: '2026-11-11T00:00:00Z' }],
    findings: [{ id: 'F1', status: 'resolved', reviewHead: H('8'), note: 'Fixed in a8bc536: install now updates an existing map.' }] }) } };
  const [d] = corpusCandidates(s).defect;
  assert.equal(d.expected[0].text, 'Fixed in a8bc536: install now updates an existing map.');
  assert.equal(d.expected[0].note, 'Fixed in a8bc536: install now updates an existing map.');
});

test('Phase 4: an escape is confirmed by a named fix or a wont-fix verdict, dismissed by not-a-bug, else open', async () => {
  const { escapeVerdict } = await import('../core/bench.mjs');
  assert.equal(escapeVerdict({ status: 'resolved', note: 'e8f4468: red-first' }), 'confirmed');
  assert.equal(escapeVerdict({ status: 'accepted', acceptedAs: 'wont-fix', note: 'real, out of scope' }), 'confirmed');
  assert.equal(escapeVerdict({ status: 'accepted', acceptedAs: 'not-a-bug', note: 'misread' }), 'dismissed');
  assert.equal(escapeVerdict({ status: 'accepted', note: 'Nothing to fix or answer.' }), 'dismissed');
  assert.equal(escapeVerdict({ status: 'resolved', note: 'done' }), 'open', 'resolved with no commit named is not adjudicated');
  assert.equal(escapeVerdict({ status: 'open' }), 'open');
  assert.equal(escapeVerdict({ status: 'open', acceptedAs: 'not-a-bug', note: 'reopened: red again' }), 'open', 'a reason left from an earlier settle counts only while accepted');
});

test('Phase 4 replay: every reviewed head of the named records becomes an eval case; others are skipped with why', async () => {
  const { replayCorpus } = await import('../core/bench.mjs');
  const r = replayCorpus(state, ['W-1', 'W-3', 'W-5', 'W-99']);
  assert.deepEqual(r.cases.map(c => [c.id, c.split]), [['R-miss-W-1-aaaaaaa', 'eval'], ['R-defect-W-3-ccccccc', 'eval']]);
  assert.deepEqual(r.skipped, [{ work: 'W-5', why: 'no internal review at a PR head with a settled outcome' }, { work: 'W-99', why: 'no such record' }]);
});
