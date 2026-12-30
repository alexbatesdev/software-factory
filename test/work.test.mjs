import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWork, applyEvent, updateWork, gate, migrate, syncIntake, observeHead, unverifyHead, prReadyPreflight, observeHealth, stranded, trackOf, heldReviewed, waitsOnQuestion, settledRequests } from '../core/work.mjs';

const T = '2026-10-26T15:00:00.000Z';
const ctx = (over = {}) => ({ now: T, by: 'test', openQuestions: 0, ...over });
const build = (over = {}) => createWork({ id: 'W-1', title: 'Fix the thing', kind: 'build', criteria: ['Thing is fixed'], ...over }, ctx());
const run = (w, ...events) => events.reduce((acc, e) => applyEvent(acc, e, ctx(e.ctx)).work, w);

test('manual intake creates an intake item with a stable id, criteria and default priority', () => {
  const w = build();
  assert.equal(w.id, 'W-1');
  assert.equal(w.phase, 'intake');
  assert.equal(w.priority, 3);
  assert.deepEqual(w.criteria.map(c => c.text), ['Thing is fixed']);
  assert.equal(w.criteria[0].acceptedHead, null);
});

test('ready is refused while the item has open questions', () => {
  assert.throws(() => applyEvent(build(), { type: 'transition', to: 'ready' }, ctx({ openQuestions: 1 })), /open question/);
  assert.equal(applyEvent(build(), { type: 'transition', to: 'ready' }, ctx()).work.phase, 'ready');
});

test('a generic update cannot move the phase or touch evidence', () => {
  assert.throws(() => updateWork(build(), { phase: 'ready_for_human' }, ctx()), /phase/);
  assert.throws(() => updateWork(build(), { reviews: [] }, ctx()), /reviews/);
  const w = updateWork(build(), { priority: 1, addCriteria: ['Spec pins it'] }, ctx());
  assert.equal(w.priority, 1);
  assert.equal(w.criteria.length, 2);
});

const toImplementation = () => run(build(), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
  { type: 'transition', to: 'implementation', owner: 'sbx: stream-1' });

test('worker done only requests review', () => {
  const w = run(toImplementation(), { type: 'implementation_done', head: 'aaa' });
  assert.equal(w.phase, 'review');
  assert.equal(w.head, 'aaa');
  assert.ok(w.requests.some(r => r.type === 'review' && r.delivery === 'pending'));
  assert.throws(() => applyEvent(w, { type: 'mark_ready' }, ctx()), /review/);
});

test('review by the implementer is not independent', () => {
  const w = run(toImplementation(), { type: 'implementation_done', head: 'aaa' });
  assert.throws(() => applyEvent(w, { type: 'review', head: 'aaa', by: 'sbx: stream-1', result: 'clean' }, ctx()), /independent/);
});

test('review at a stale head is refused', () => {
  const w = run(toImplementation(), { type: 'implementation_done', head: 'aaa' });
  assert.throws(() => applyEvent(w, { type: 'review', head: 'old', by: 'reviewer', result: 'clean' }, ctx()), /head/);
});

test('a review that pushed its fixes moves the head of a record with no PR, from the head it started at', () => {
  const w = run(toImplementation(), { type: 'implementation_done', head: 'aaaaaaa1' });
  assert.throws(() => applyEvent(w, { type: 'review', head: 'bbbbbbb2', from: 'ccccccc3', by: 'reviewer', result: 'clean' }, ctx()), /head/);
  const r = run(w, { type: 'review', head: 'bbbbbbb2', from: 'aaaaaaa1', by: 'reviewer', result: 'clean' });
  assert.equal(r.head, 'bbbbbbb2');
  assert.equal(r.phase, 'ready_for_human');
  const pr = run(toImplementation(), { type: 'implementation_done', head: 'aaaaaaa1' });
  pr.links = { pr: 'https://github.com/o/r/pull/1' };
  assert.throws(() => applyEvent(pr, { type: 'review', head: 'bbbbbbb2', from: 'aaaaaaa1', by: 'reviewer', result: 'clean' }, ctx()), /head/);
});

test('findings -> fixes -> a clean re-review is ready for human, with no checks or criteria recorded', () => {
  let w = run(toImplementation(), { type: 'implementation_done', head: 'aaa' },
    { type: 'review', head: 'aaa', by: 'reviewer', result: 'findings', findings: [{ text: 'missing nil guard', severity: 'P2' }] });
  assert.equal(w.phase, 'fixes');
  const fid = w.findings[0].id;
  w = run(w, { type: 'finding', findingId: fid, status: 'resolved', note: 'guarded in bbb' },
    { type: 'implementation_done', head: 'bbb' });
  assert.equal(w.phase, 'rereview');
  w = run(w, { type: 'review', head: 'bbb', by: 'reviewer', result: 'clean' });
  assert.deepEqual(gate(w), { ok: true, reasons: [] });
  assert.equal(w.phase, 'ready_for_human');
});

test('an accepted finding needs a note', () => {
  const w = run(toImplementation(), { type: 'implementation_done', head: 'aaa' },
    { type: 'review', head: 'aaa', by: 'reviewer', result: 'findings', findings: [{ text: 'nit' }] });
  assert.throws(() => applyEvent(w, { type: 'finding', findingId: w.findings[0].id, status: 'accepted' }, ctx()), /note/);
});

test('a later commit invalidates the review and readiness', () => {
  let w = run(toImplementation(), { type: 'implementation_done', head: 'aaa' },
    { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean' },
    { type: 'check', name: 'rspec', head: 'aaa', result: 'pass' });
  w = run(w, { type: 'criterion', criterionId: w.criteria[0].id, accepted: true, head: 'aaa' }, { type: 'mark_ready' });
  assert.equal(w.phase, 'ready_for_human');
  w = run(w, { type: 'head', sha: 'ccc' });
  assert.equal(w.phase, 'rereview');
  const g = gate(w);
  assert.equal(g.ok, false);
  assert.match(g.reasons.join(' '), /review at ccc/);
});

test('non-PR work completes with an accepted artifact, without a head', () => {
  let w = createWork({ id: 'W-2', title: 'Research ATS ACs', kind: 'research', criteria: ['Findings cite tasks'] }, ctx());
  w = run(w, { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'transition', to: 'implementation', owner: 'sup: stream-2' });
  assert.throws(() => applyEvent(w, { type: 'complete', artifact: '/tmp/x.md' }, ctx()), /criteri/);
  w = run(w, { type: 'criterion', criterionId: w.criteria[0].id, accepted: true });
  w = run(w, { type: 'complete', artifact: '/Users/dev/Code/plans/ats.md' });
  assert.equal(w.phase, 'done');
  assert.equal(w.completion.artifact, '/Users/dev/Code/plans/ats.md');
});

test('out-of-scope discovery spawns a proposed item; in-scope stays on the item', () => {
  const w = toImplementation();
  const a = applyEvent(w, { type: 'discovery', text: 'seeds are slow', inScope: false }, ctx());
  assert.equal(a.spawn.phase, 'proposed');
  assert.equal(a.spawn.proposedFrom, 'W-1');
  const b = applyEvent(w, { type: 'discovery', text: 'nil guard missing here', inScope: true }, ctx());
  assert.equal(b.spawn, undefined);
  assert.equal(b.work.findings.at(-1).text, 'nil guard missing here');
});

test('pause and cancel are requests whose delivery and ack are tracked separately', () => {
  let w = toImplementation();
  w = run(w, { type: 'request', request: 'cancel' });
  const r = w.requests.at(-1);
  assert.equal(r.delivery, 'pending');
  assert.equal(w.phase, 'implementation', 'a request alone changes nothing');
  w = run(w, { type: 'delivery', requestId: r.id, status: 'failed', detail: 'pane gone' });
  assert.equal(w.requests.at(-1).delivery, 'failed');
  assert.equal(w.phase, 'implementation');
  w = run(w, { type: 'ack', requestId: r.id, by: 'code-e1', outcome: 'done' });
  assert.equal(w.phase, 'cancelled');
});

test('intake phase follows triage until the item is queued', () => {
  let w = build();
  w = syncIntake(w, { bucket: 'clarify', openQuestions: 2 });
  assert.equal(w.phase, 'clarification');
  w = syncIntake(w, { bucket: 'clarify', openQuestions: 0 });
  assert.equal(w.phase, 'ready');
  w = run(w, { type: 'transition', to: 'queued' });
  assert.equal(syncIntake(w, { bucket: 'rewrite', openQuestions: 0 }).phase, 'queued');
});

test('migration is additive: keeps every question, links them, and is idempotent', () => {
  const old = {
    items: { 'tw-1': { firstSeen: T, triage: { bucket: 'clarify' } }, 'app-7': { firstSeen: T } },
    questions: { 'TB-1': { item: 'tw-1', status: 'open', title: 'q' }, 'TB-2': { from: 'sup: x', status: 'answered', title: 'p' } },
    nextQuestion: 45, streams: {}, dispatches: [],
  };
  const s = migrate(structuredClone(old), T);
  assert.equal(s.schema, 2);
  assert.equal(Object.keys(s.work).length, 2);
  assert.equal(s.nextQuestion, 45);
  assert.deepEqual(Object.keys(s.questions), ['TB-1', 'TB-2']);
  assert.equal(s.questions['TB-1'].work, s.workBySource['tw-1']);
  assert.equal(s.questions['TB-2'].status, 'answered');
  const again = migrate(structuredClone(s), T);
  assert.deepEqual(again, s);
  assert.deepEqual(JSON.parse(JSON.stringify(again)), again, 'survives a save and reload');
});

// Regressions from Dot's adversarial review (spamton-dashboard-adversarial.mjs), plus check coverage and dependencies.
const reviewing = () => run(toImplementation(), { type: 'implementation_done', head: 'aaa' });
const evidenced = w => run(w, { type: 'check', name: 'suite', head: w.head, result: 'pass' }, { type: 'criterion', criterionId: 'C1', accepted: true, head: w.head });
const readyAt = () => run(evidenced(run(reviewing(), { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean' })), { type: 'mark_ready' });

test('a resolved finding cannot skip re-review', () => {
  let w = run(reviewing(), { type: 'review', head: 'aaa', by: 'reviewer', result: 'findings', findings: [{ text: 'bug' }] });
  w = evidenced(run(w, { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed' }));
  assert.throws(() => applyEvent(w, { type: 'mark_ready' }, ctx()), /review/);
});

test('an open question or unfinished dependency blocks readiness', () => {
  const w = applyEvent(reviewing(), { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean' }, ctx({ openQuestions: 1 })).work;
  assert.equal(w.phase, 'review', 'a clean review with a question open stays in review');
  assert.throws(() => applyEvent(w, { type: 'mark_ready' }, ctx({ openQuestions: 1 })), /question/);
  assert.throws(() => applyEvent(w, { type: 'mark_ready' }, ctx({ openDeps: ['W-9'] })), /W-9/);
});

test('a failing check takes away the ready label', () => {
  assert.notEqual(run(readyAt(), { type: 'check', head: 'aaa', name: 'suite', result: 'fail' }).phase, 'ready_for_human');
});

test('started build work cannot change kind to escape review', () => {
  assert.throws(() => updateWork(reviewing(), { kind: 'research' }, ctx()), /kind/);
  assert.equal(updateWork(build(), { kind: 'research' }, ctx()).kind, 'research');
});

test('review findings raise a fixes request', () => {
  const w = run(reviewing(), { type: 'review', head: 'aaa', by: 'reviewer', result: 'findings', findings: [{ text: 'bug' }] });
  assert.ok(w.requests.some(r => r.type === 'fixes' && r.delivery === 'pending'));
});

test('every required check must pass at the current head', () => {
  let w = updateWork(build(), { requiredChecks: ['rspec', 'jest'] }, ctx());
  w = run(w, { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'transition', to: 'implementation', owner: 'sbx: s' },
    { type: 'implementation_done', head: 'aaa' }, { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean' },
    { type: 'check', name: 'rspec', head: 'aaa', result: 'pass' }, { type: 'criterion', criterionId: 'C1', accepted: true, head: 'aaa' });
  assert.match(gate(w).reasons.join(' '), /jest/);
  w = run(w, { type: 'check', name: 'jest', head: 'aaa', result: 'pass' });
  assert.equal(gate(w).ok, true);
});

test('unfinished dependencies block queueing and starting', () => {
  const w = run(build(), { type: 'transition', to: 'ready' });
  assert.throws(() => applyEvent(w, { type: 'transition', to: 'queued' }, ctx({ openDeps: ['W-9'] })), /W-9/);
  const q = run(w, { type: 'transition', to: 'queued' });
  assert.throws(() => applyEvent(q, { type: 'transition', to: 'implementation' }, ctx({ openDeps: ['W-9'] })), /W-9/);
});

test('a PR-linked item needs a verified current head before ready', () => {
  let w = run(updateWork(build(), { links: { pr: 'https://github.com/acme-org/app/pull/1' } }, ctx()),
    { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'transition', to: 'implementation', owner: 'sbx: s' },
    { type: 'implementation_done', head: 'aaa' });
  w = evidenced(run(w, { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean' }));
  assert.equal(gate(w).ok, true, 'the worker reported the head itself');
  w = observeHead(w, { sha: 'aaa', via: 'github' }, ctx());
  w = unverifyHead(w, ctx());
  assert.match(gate(w).reasons.join(' '), /not verified/, 'GitHub stopped seeing the PR');
  w = run(w, { type: 'head', sha: 'aaa' });
  assert.equal(gate(w).ok, true, 'an explicit head report verifies it again');
  w = run(w, { type: 'mark_ready' });
  w = observeHead(w, { sha: 'ddd', via: 'github' }, ctx());
  assert.equal(w.phase, 'rereview', 'a commit seen on GitHub invalidates readiness');
  assert.equal(w.head, 'ddd');
});

// ---------- automation slice ----------
test('queueing creates the dispatch request; asking again is idempotent', () => {
  let w = run(build(), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' });
  assert.deepEqual(w.requests.map(r => [r.type, r.delivery]), [['dispatch', 'pending']]);
  w = run(w, { type: 'request', request: 'dispatch' });
  assert.equal(w.requests.filter(r => r.type === 'dispatch').length, 1);
});

const PR = 'https://github.com/acme-org/app/pull/77';
const readyPr = () => {
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: 'aaa' });
  return run(evidenced(run(w, { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean' })), { type: 'mark_ready' });
};

test('PR-ready authorization is pinned to the PR and the exact head, and a new head drops it', () => {
  assert.throws(() => applyEvent(readyPr(), { type: 'authorize_pr_ready', prUrl: PR, head: 'zzz' }, ctx()), /head/);
  assert.throws(() => applyEvent(readyPr(), { type: 'authorize_pr_ready', prUrl: 'https://github.com/acme-org/app/pull/78', head: 'aaa' }, ctx()), /PR/);
  let w = run(readyPr(), { type: 'authorize_pr_ready', prUrl: PR, head: 'aaa' });
  assert.equal(w.prReadyAuth.head, 'aaa');
  w = observeHead(w, { sha: 'bbb', via: 'github' }, ctx());
  assert.equal(w.prReadyAuth, null);
});

test('PR-ready preflight needs ready phase, gate, authorization and a fresh matching remote head', () => {
  const w = run(readyPr(), { type: 'authorize_pr_ready', prUrl: PR, head: 'aaa' });
  assert.deepEqual(prReadyPreflight(w, { head: 'aaa', isDraft: true }, ctx()), []);
  assert.match(prReadyPreflight(w, { head: 'ccc', isDraft: true }, ctx()).join(' '), /GitHub shows ccc/);
  assert.match(prReadyPreflight(w, null, ctx()).join(' '), /read/);
  assert.match(prReadyPreflight(readyPr(), { head: 'aaa', isDraft: true }, ctx()).join(' '), /authoriz/);
  assert.match(prReadyPreflight(w, { head: 'aaa', isDraft: true }, ctx({ openQuestions: 1 })).join(' '), /question/);
});

test('migration gives existing work records the automation fields without touching the rest', () => {
  const legacy = { id: 'W-5', title: 'old', kind: 'build', phase: 'intake', criteria: [], requests: [], updates: [], findings: [], reviews: [], checks: [] };
  const s = migrate({ items: {}, questions: {}, work: { 'W-5': structuredClone(legacy) }, workBySource: {}, nextWork: 6, schema: 2 }, T);
  const w = s.work['W-5'];
  assert.deepEqual(w.prReadyOps, []);
  assert.equal(w.prReadyAuth, null);
  assert.equal(w.headVerified, null);
  assert.deepEqual(w.requiredChecks, []);
  assert.equal(w.title, 'old');
});

// ---------- reality correction ----------
test('reconcile records what is already happening, with evidence and no request', () => {
  const w = run(build(), { type: 'reconcile', phase: 'implementation', owner: 'sup-stream-conf-stack', evidence: 'triage-2026-10-27-R2-brief.md' });
  assert.equal(w.phase, 'implementation');
  assert.equal(w.owner, 'sup-stream-conf-stack');
  assert.equal(w.requests.length, 0, 'no dispatch request, so no notice');
  assert.equal(w.reconciled.evidence, 'triage-2026-10-27-R2-brief.md');
  assert.throws(() => applyEvent(build(), { type: 'reconcile', phase: 'implementation', owner: 'x' }, ctx()), /evidence/);
  assert.throws(() => applyEvent(build(), { type: 'reconcile', phase: 'ready_for_human', evidence: 'x' }, ctx()), /reconcile/);
});

test('reconciling to review keeps the head but grants no review evidence', () => {
  const w = run(build(), { type: 'reconcile', phase: 'review', head: '76fa170cb90', evidence: 'Stream 1 report' });
  assert.equal(w.phase, 'review');
  assert.equal(w.head, '76fa170cb90');
  assert.equal(w.reviews.length, 0);
  assert.equal(w.requests.length, 0);
  assert.equal(gate(w).ok, false);
});

test('an external dependency is a wait, not a question, and blocks the start', () => {
  let w = updateWork(build(), { externalDeps: [{ ref: 'app#8050', text: '#8050 merges, then "go build" from the head' }] }, ctx());
  w = run(w, { type: 'reconcile', phase: 'queued', evidence: 'head evidence D1' });
  assert.throws(() => applyEvent(w, { type: 'transition', to: 'implementation' }, ctx()), /#8050/);
  assert.equal(syncIntake(run(build(), { type: 'reconcile', phase: 'ready', evidence: 'x' }), { bucket: 'clarify', openQuestions: 3 }).phase, 'ready', 'triage does not override a reconciled phase');
});

test('migration marks questions verified or unverified without touching their content', () => {
  const s = migrate({ items: {}, work: {}, questions: { 'TB-1': { status: 'open', title: 'auto' }, 'TB-2': { status: 'open', title: 'agent', source: 'inbox' }, 'TB-3': { status: 'answered', title: 'done', answer: { choice: 'a' } } } }, T);
  assert.deepEqual(['TB-1', 'TB-2', 'TB-3'].map(k => s.questions[k].verification), ['unverified', 'verified', 'unverified']);
  assert.deepEqual(s.questions['TB-3'].answer, { choice: 'a' });
  assert.equal(s.questions['TB-1'].status, 'open');
});

test('a reconcile report cannot overwrite a head GitHub verified', () => {
  let w = observeHead(build(), { sha: 'new111', via: 'github' }, ctx());
  w = run(w, { type: 'reconcile', phase: 'implementation', head: 'old000', evidence: 'stale report' });
  assert.equal(w.head, 'new111');
});

test('a links update merges; null removes one link; nothing else is lost', () => {
  let w = updateWork(build(), { links: { source: 'https://tw/1', artifact: '/tmp/a.md' } }, ctx());
  w = updateWork(w, { links: { pr: 'https://github.com/acme-org/app/pull/1' } }, ctx());
  assert.deepEqual(Object.keys(w.links).sort(), ['artifact', 'pr', 'source']);
  w = updateWork(w, { links: { artifact: null } }, ctx());
  assert.deepEqual(Object.keys(w.links).sort(), ['pr', 'source']);
});

test('a stale completion report never rolls back a GitHub-observed head and is flagged', () => {
  let w = run(toImplementation());
  w = observeHead(w, { sha: 'new111', via: 'github' }, ctx());
  w = run(w, { type: 'implementation_done', head: 'old000' });
  assert.equal(w.head, 'new111');
  assert.equal(w.staleReports.at(-1).reported, 'old000');
  assert.equal(w.requests.at(-1).head, 'new111', 'review is requested for what GitHub shows');
});

test('a short SHA matches the full head it abbreviates', () => {
  const full = '76fa170cb90116df362da8b931fff9d4bc736f48';
  let w = observeHead(run(toImplementation()), { sha: full, via: 'github' }, ctx());
  w = run(w, { type: 'implementation_done', head: '76fa170cb90' });
  assert.equal(w.head, full);
  assert.equal(w.staleReports, undefined, 'not flagged stale');
  w = run(w, { type: 'review', head: '76fa170', by: 'reviewer', result: 'clean' });
  assert.equal(w.reviews.at(-1).head, full);
});

// ---------- historical (retrospective) reconciliation ----------
const merged = n => ({ url: `https://github.com/acme-org/app/pull/${n}`, state: 'MERGED', head: `h${n}`, mergedAt: '2026-10-20T00:00:00Z' });
const opened = n => ({ url: `https://github.com/acme-org/app/pull/${n}`, state: 'OPEN', head: `h${n}`, isDraft: false });

test('retro completed needs full coverage and every cited PR merged, and fakes no evidence', () => {
  const w = run(build(), { type: 'retro_close', outcome: 'completed', coverage: 'full', prs: [merged(1), merged(2)], evidence: 'Sync comment 123: PR #1 merged', ctx: { verifiedPrs: [merged(1), merged(2)] } });
  assert.equal(w.phase, 'done');
  assert.deepEqual([w.retro.outcome, w.retro.coverage, w.retro.prs.length], ['completed', 'full', 2]);
  assert.deepEqual([w.reviews.length, w.checks.length, w.criteria.some(c => c.accepted)], [0, 0, false], 'no review, check or acceptance invented');
  assert.equal(w.prReadyOps.length, 0);
});

test('partial coverage, an open PR, or an unverified PR state is refused as completed', () => {
  assert.throws(() => applyEvent(build(), { type: 'retro_close', outcome: 'completed', coverage: 'partial', prs: [merged(1)], evidence: 'x' }, ctx({ verifiedPrs: [merged(1)] })), /full coverage/);
  assert.throws(() => applyEvent(build(), { type: 'retro_close', outcome: 'completed', coverage: 'full', prs: [merged(1), opened(2)], evidence: 'x' }, ctx({ verifiedPrs: [merged(1), opened(2)] })), /#2 is OPEN/);
  assert.throws(() => applyEvent(build(), { type: 'retro_close', outcome: 'completed', coverage: 'full', prs: [merged(1)], evidence: 'x' }, ctx({ verifiedPrs: [] })), /verified/);
});

test('superseded and duplicate name their target; an open PR records coverage without closing', () => {
  assert.throws(() => applyEvent(build(), { type: 'retro_close', outcome: 'duplicate', evidence: 'x' }, ctx()), /target/);
  assert.equal(run(build(), { type: 'retro_close', outcome: 'duplicate', target: 'W-9', evidence: 'same TW' }).retro.target, 'W-9');
  const w = run(build(), { type: 'coverage', state: 'open-pr', prs: [opened(5)], evidence: 'Sync comment: PR #5 opened', ctx: { verifiedPrs: [opened(5)] } });
  assert.deepEqual([w.phase, w.coverage.state, w.owner], ['intake', 'open-pr', null], 'not done, no worker assumed');
  const p = run(build(), { type: 'coverage', state: 'partial', prs: [merged(6)], missing: 'subtask 2 not covered', evidence: 'x' });
  assert.equal(p.coverage.missing, 'subtask 2 not covered');
});

test('retro close refuses active, owned or requested work at the model, whatever the route checked earlier', () => {
  const act = run(build(), { type: 'reconcile', phase: 'implementation', owner: 'sup: x', evidence: 'x' });
  assert.throws(() => applyEvent(act, { type: 'retro_close', outcome: 'duplicate', target: 'W-9', evidence: 'x' }, ctx()), /active|assigned/);
  const owned = updateWork(build(), { owner: 'sup: x' }, ctx());
  assert.throws(() => applyEvent(owned, { type: 'retro_close', outcome: 'duplicate', target: 'W-9', evidence: 'x' }, ctx()), /assigned/);
  const req = run(build(), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' });
  assert.throws(() => applyEvent(req, { type: 'retro_close', outcome: 'duplicate', target: 'W-9', evidence: 'x' }, ctx()), /active|request/);
});

test('work an open PR carries, or whose coverage is unknown, cannot be marked ready or queued; partial or none is known work left to build', () => {
  for (const state of ['open-pr', 'unknown']) {
    const w = run(build(), { type: 'coverage', state, evidence: 'matrix', ctx: { verifiedPrs: [{ url: 'u', state: 'OPEN' }] } });
    assert.throws(() => applyEvent(w, { type: 'transition', to: 'ready' }, ctx()), /coverage/, state);
  }
  for (const state of ['partial', 'none']) {
    const w = run(build(), { type: 'coverage', state, evidence: 'matrix', missing: 'the send' });
    assert.equal(run(w, { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }).phase, 'queued', state);
    assert.equal(syncIntake(w, { bucket: 'ready', openQuestions: 0 }).phase, 'ready', `${state}: triage lifts it like any other work`);
  }
  const readyThenCovered = run(build(), { type: 'transition', to: 'ready' }, { type: 'coverage', state: 'open-pr', evidence: 'x', ctx: { verifiedPrs: [{ url: 'u', state: 'OPEN' }] } });
  assert.throws(() => applyEvent(readyThenCovered, { type: 'transition', to: 'queued' }, ctx()), /coverage/);
  assert.equal(syncIntake(run(build(), { type: 'coverage', state: 'unknown', evidence: 'x' }), { bucket: 'ready', openQuestions: 0 }).phase, 'intake', 'triage does not lift it to ready');
});

test('open-pr coverage needs a PR that is open now; mixed states are fine if one is', () => {
  const pr = (n, state) => ({ url: `https://github.com/acme-org/app/pull/${n}`, state });
  assert.throws(() => applyEvent(build(), { type: 'coverage', state: 'open-pr', prs: [pr(1, 'MERGED'), pr(2, 'CLOSED')], evidence: 'x' }, ctx({ verifiedPrs: [pr(1, 'MERGED'), pr(2, 'CLOSED')] })), /open now/);
  assert.throws(() => applyEvent(build(), { type: 'coverage', state: 'open-pr', prs: [pr(3, 'UNREADABLE')], evidence: 'x' }, ctx({ verifiedPrs: [] })), /open now/);
  const w = run(build(), { type: 'coverage', state: 'open-pr', prs: [pr(4, 'MERGED'), pr(5, 'OPEN')], evidence: 'x', ctx: { verifiedPrs: [pr(4, 'MERGED'), pr(5, 'OPEN')] } });
  assert.equal(w.coverage.state, 'open-pr');
});

// ---------- structured assignments ----------
const inReview = () => { const w = run(toImplementation(), { type: 'implementation_done', head: 'ce77' }); return run(w, { type: 'ack', requestId: w.requests.find(r => r.type === 'review').id, by: 'code-e1', outcome: 'received' }); };

test('a started fixes assignment moves review to fixes and keeps the review request history', () => {
  const before = inReview();
  const w = run(before, { type: 'assign', assignmentId: 'R3', kind: 'fixes', owner: 'sup: stream-conf-stack', status: 'started', evidence: 'head evidence', brief: 'b.md' });
  assert.equal(w.phase, 'fixes');
  assert.equal(w.owner, 'sup: stream-conf-stack');
  assert.deepEqual(w.assignments.map(a => [a.id, a.status, a.version]), [['R3', 'started', 1]]);
  assert.equal(w.requests.find(r => r.type === 'review').ack.outcome, 'received', 'review request history kept');
  assert.equal(w.requests.length, before.requests.length, 'no new request');
});

test('a queued assignment queues without a request, and cannot start before its dependency', () => {
  const w = run(build(), { type: 'assign', assignmentId: 'R4', kind: 'fixes', owner: 'sup: stream-1 (support+sec)', status: 'queued', dependsOn: ['W-76'], evidence: 'x' });
  assert.equal(w.phase, 'queued');
  assert.equal(w.requests.length, 0);
  assert.throws(() => applyEvent(w, { type: 'progress', assignmentId: 'R4', expectedVersion: 1, stage: 'started' }, ctx({ openDeps: ['W-76'] })), /W-76/);
  const s = run(w, { type: 'progress', assignmentId: 'R4', expectedVersion: 1, stage: 'started' });
  assert.deepEqual([s.phase, s.assignments[0].status, s.assignments[0].version], ['fixes', 'started', 2]);
});

test('stale or non-current assignment reports are rejected, never applied', () => {
  let w = run(inReview(), { type: 'assign', assignmentId: 'R3', kind: 'fixes', owner: 'sup: x', status: 'started', evidence: 'x' });
  assert.throws(() => applyEvent(w, { type: 'progress', assignmentId: 'R3', expectedVersion: 0, stage: 'working' }, ctx()), /version/);
  assert.throws(() => applyEvent(w, { type: 'progress', assignmentId: 'R2', expectedVersion: 1, stage: 'working' }, ctx()), /current/);
  assert.throws(() => applyEvent(w, { type: 'assign', assignmentId: 'R3', kind: 'fixes', owner: 'sup: x', status: 'started', evidence: 'x' }, ctx()), /already/);
});

test('done on an assignment requests review once; a second done is a no-op', () => {
  let w = run(inReview(), { type: 'assign', assignmentId: 'R3', kind: 'fixes', owner: 'sup: x', status: 'started', evidence: 'x' });
  w = run(w, { type: 'assignment_done', assignmentId: 'R3', expectedVersion: 1, head: 'dd11' });
  assert.equal(w.phase, 'rereview');
  assert.equal(w.requests.filter(r => r.type === 'review').length, 2, 'one new review request for the fix round');
  assert.throws(() => applyEvent(w, { type: 'assignment_done', assignmentId: 'R3', expectedVersion: 2, head: 'dd11' }, ctx()), /done/);
  assert.equal(gate(w).ok, false, 'no review recorded at dd11: the gate still holds');
});

test('a direct started assign checks its own new dependencies; an unknown dependency never allows a start', () => {
  const ev = { type: 'assign', assignmentId: 'R4', kind: 'fixes', owner: 'sup: x', status: 'started', dependsOn: ['W-76'], evidence: 'x' };
  assert.throws(() => applyEvent(build(), ev, ctx({ depPhase: d => (d === 'W-76' ? 'implementation' : undefined) })), /W-76/);
  assert.throws(() => applyEvent(build(), ev, ctx({ depPhase: () => undefined })), /W-76/);
  assert.equal(applyEvent(build(), ev, ctx({ depPhase: () => 'ready_for_human' })).work.phase, 'fixes');
});

test('W-1252: discovery starts from the queue and preserves its historical and PR baselines', () => {
  const current = { now: '2026-12-15T20:00:00.000Z' };
  const assign = { type: 'assign', assignmentId: 'R1', kind: 'discovery', status: 'started', owner: 'sbx: stream-2', evidence: 'Read-only brief' };
  const started = run(build(), { ...assign, ctx: current });
  assert.deepEqual([started.phase, started.implementer, started.assignments[0].startedFrom.phase], ['implementation', null, 'queued']);

  const historical = run(build(), assign);
  assert.equal(historical.phase, 'queued');
  const working = run(historical, { type: 'progress', assignmentId: 'R1', expectedVersion: 1, stage: 'working', ctx: current });
  assert.equal(working.phase, 'implementation');
  const cancelled = run(working, { type: 'cancel_assignment', assignmentId: 'R1', expectedVersion: 2, evidence: 'Scout cancelled', ctx: current });
  assert.equal(cancelled.phase, 'queued');

  const linked = build({ links: { pr: 'https://github.com/example/repo/pull/1' } });
  assert.equal(run(linked, { ...assign, ctx: current }).phase, 'queued');
});

test('working needs a started assignment; queued or blocked work restarts through started', () => {
  const q = run(build(), { type: 'assign', assignmentId: 'R4', kind: 'fixes', owner: 'sup: x', status: 'queued', evidence: 'x' });
  assert.throws(() => applyEvent(q, { type: 'progress', assignmentId: 'R4', expectedVersion: 1, stage: 'working' }, ctx()), /queued/);
  const b = run(q, { type: 'progress', assignmentId: 'R4', expectedVersion: 1, stage: 'started' }, { type: 'progress', assignmentId: 'R4', expectedVersion: 2, stage: 'blocked' });
  assert.throws(() => applyEvent(b, { type: 'progress', assignmentId: 'R4', expectedVersion: 3, stage: 'working' }, ctx()), /blocked/);
  const s = run(b, { type: 'progress', assignmentId: 'R4', expectedVersion: 3, stage: 'started' }, { type: 'progress', assignmentId: 'R4', expectedVersion: 4, stage: 'working' });
  assert.deepEqual([s.assignments[0].status, s.assignments[0].version], ['started', 5]);
});

test('a new assignment replaces the current one only when it names it at its version', () => {
  const w = run(inReview(), { type: 'assign', assignmentId: 'R3', kind: 'fixes', owner: 'sup: x', status: 'started', evidence: 'x' });
  const next = { type: 'assign', assignmentId: 'R5', kind: 'fixes', owner: 'sup: x', status: 'queued', evidence: 'y' };
  assert.throws(() => applyEvent(w, next, ctx()), /R3/);
  assert.throws(() => applyEvent(w, { ...next, supersedes: 'R3', expectedVersion: 0 }, ctx()), /version/);
  const s = run(w, { ...next, supersedes: 'R3', expectedVersion: 1 });
  assert.deepEqual(s.assignments.map(a => [a.id, a.status]), [['R3', 'superseded'], ['R5', 'queued']]);
  assert.ok(s.assignments[0].history.length, 'old assignment history kept');
});

test('reconcile and legacy done cannot move work that has a current assignment', () => {
  const w = run(toImplementation(), { type: 'assign', assignmentId: 'R1', kind: 'implementation', owner: 'sup: x', status: 'started', evidence: 'x' });
  assert.throws(() => applyEvent(w, { type: 'reconcile', phase: 'review', evidence: 'x' }, ctx()), /R1/);
  assert.throws(() => applyEvent(w, { type: 'implementation_done', head: 'aa11bb22' }, ctx()), /R1/);
});

test('assignment done is checked against the fresh GitHub head', () => {
  const w = run(toImplementation(), { type: 'assign', assignmentId: 'R1', kind: 'implementation', owner: 'sup: x', status: 'started', evidence: 'x' });
  const done = { type: 'assignment_done', assignmentId: 'R1', expectedVersion: 1, head: 'aaaa1111bbbb' };
  assert.throws(() => applyEvent(w, done, ctx({ prHead: 'cccc2222dddd' })), /GitHub shows cccc2222dddd/);
  const ok = applyEvent(w, { ...done, head: 'cccc222' }, ctx({ prHead: 'cccc2222dddd' })).work;
  assert.equal(ok.requests.find(r => r.type === 'review').head, 'cccc2222dddd', 'review targets the GitHub head');
  const verifiedOld = { ...w, head: 'eeee3333', headVerified: { via: 'github', sha: 'eeee3333', at: T } };
  assert.throws(() => applyEvent(verifiedOld, done, ctx({ prHead: null })), /can't confirm/);
});

test('a finished assignment is recorded as history only: no phase, owner or request change, and only at the current head', () => {
  const w = run(inReview(), { type: 'head', sha: 'ce77aaaa' });
  const ev = { type: 'assign', assignmentId: 'R3', kind: 'fixes', owner: 'sup: s', status: 'done', head: 'ce77aaa', evidence: 'stream report' };
  const s = run(w, ev);
  assert.deepEqual([s.phase, s.owner, s.requests.length], [w.phase, w.owner, w.requests.length]);
  assert.deepEqual([s.assignments[0].status, s.assignments[0].doneHead], ['done', 'ce77aaaa']);
  assert.throws(() => applyEvent(w, { ...ev, head: 'bbbb1111' }, ctx()), /current head/);
});

test('--after waits for the other worker to finish, not for its review', () => {
  const q = run(build(), { type: 'assign', assignmentId: 'R4', kind: 'fixes', owner: 'sup: s', status: 'queued', after: ['W-76'], evidence: 'x' });
  assert.deepEqual(q.deps, [], 'a scheduling wait is not a work dependency');
  const start = { type: 'progress', assignmentId: 'R4', expectedVersion: 1, stage: 'started' };
  assert.throws(() => applyEvent(q, start, ctx({ depPhase: () => 'implementation' })), /W-76/);
  assert.throws(() => applyEvent(q, start, ctx({ depPhase: () => undefined })), /W-76/);
  assert.equal(applyEvent(q, start, ctx({ depPhase: () => 'rereview' })).work.phase, 'fixes');
});

test('the full SHA of the current short head is the same commit: no invalidation, no rereview', () => {
  const w = run(toImplementation(), { type: 'implementation_done', head: '7fdd3cb639e' });
  const s = observeHead(w, { sha: '7fdd3cb639e7e25c07cfabc21b6285179f9f45a7', via: 'github' }, ctx());
  assert.deepEqual([s.phase, s.head, s.requests.find(r => r.type === 'review').head], ['review', '7fdd3cb639e7e25c07cfabc21b6285179f9f45a7', '7fdd3cb639e7e25c07cfabc21b6285179f9f45a7']);
  assert.ok(!s.updates.some(u => /New commit/.test(u.text)));
});

test('a false new-commit move is corrected with a note, keeping the original entry', () => {
  const full = '7fdd3cb639e7e25c07cfabc21b6285179f9f45a7';
  const w = { ...run(toImplementation(), { type: 'implementation_done', head: '7fdd3cb639e' }), phase: 'rereview', head: full };
  w.updates = [...w.updates, { at: T, by: 'github', text: `New commit ${full} replaces 7fdd3cb639e; review, checks and criteria from 7fdd3cb639e no longer count.` }];
  const s = run(w, { type: 'correct_head', from: '7fdd3cb639e', to: full, phase: 'review', evidence: 'same commit' });
  assert.equal(s.phase, 'review');
  assert.ok(s.updates.some(u => /New commit/.test(u.text)) && /Correction/.test(s.updates.at(-1).text));
  assert.throws(() => applyEvent(w, { type: 'correct_head', from: 'aaaa1111', to: full, phase: 'review', evidence: 'x' }, ctx()), /same commit/);
});

test('a review request is refreshed at the current head once, keeping the old one', () => {
  const w = { ...run(toImplementation(), { type: 'implementation_done', head: 'ce77ce77ce6' }), phase: 'rereview', head: '0cc252ebbc9fe35f' };
  const s = run(w, { type: 'request_review', evidence: 'R3 done at 0cc' });
  assert.deepEqual(s.requests.filter(r => r.type === 'review').map(r => r.head), ['ce77ce77ce6', '0cc252ebbc9fe35f']);
  assert.throws(() => applyEvent(s, { type: 'request_review', evidence: 'again' }, ctx()), /already/);
});

test('a running review and a queued fix round coexist; the fix waits for the review unless marked parallel', () => {
  const w = run(inReview(), { type: 'assign', assignmentId: 'R3', kind: 'review', owner: 'pr-8363-trusted-review', status: 'started', evidence: 'x' });
  const fx = { type: 'assign', assignmentId: 'R4', kind: 'fixes', owner: 'sup: s', status: 'queued', evidence: 'blocker' };
  assert.throws(() => applyEvent(w, fx, ctx()), /afterAssignments: \["R3"\], or parallel: true/);
  assert.throws(() => applyEvent(w, { ...fx, afterAssignments: '["R3"]' }, ctx()), /afterAssignments is a list of R-n ids/, 'a list sent as text is refused, not read letter by letter (W-1484)');
  const q = run(w, { ...fx, afterAssignments: ['R3'] });
  assert.deepEqual(q.assignments.map(a => [a.id, a.status]), [['R3', 'started'], ['R4', 'queued']], 'the review is not superseded');
  const start = { type: 'progress', assignmentId: 'R4', expectedVersion: 1, stage: 'started' };
  assert.throws(() => applyEvent(q, start, ctx()), /R3/);
  const reviewed = run(q, { type: 'assignment_done', assignmentId: 'R3', expectedVersion: 1 });
  assert.equal(run(reviewed, start).phase, 'fixes');
  const p = run(w, { ...fx, parallel: true });
  assert.equal(run(p, start).assignments.find(a => a.id === 'R4').status, 'started');
  assert.equal(run(p, { type: 'progress', assignmentId: 'R3', expectedVersion: 1, stage: 'working' }).assignments[0].version, 2, 'each lane reports on its own');
});

test("a trusted review of someone else's PR waits for Alex's own review, at the reviewed head only", () => {
  const inReview = run(build(), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'transition', to: 'implementation', owner: 'pr-1-trusted-review' },
    { type: 'implementation_done', head: 'aaa1111' });
  assert.throws(() => run(inReview, { type: 'review_for_alex', head: 'aaa1111', result: 'clean', by: 'pr-1-trusted-review' }), /artifact/);
  const stale = run(inReview, { type: 'review_for_alex', head: 'old0000', result: 'clean', artifact: 'r.md', by: 'pr-1-trusted-review' });
  assert.equal(stale.phase, 'review', 'an older commit leaves the phase alone');
  const w = run(inReview, { type: 'review_for_alex', head: 'aaa1111', result: 'findings', findings: [{ text: 'Human must verify the browser path' }], artifact: 'r.md', by: 'pr-1-trusted-review' });
  assert.deepEqual([w.phase, w.findings.length, w.reviews.at(-1).link], ['awaiting_alex_review', 1, 'r.md']);
  assert.equal(observeHead(w, { sha: 'bbb2222', via: 'github' }, ctx()).phase, 'rereview', 'a new commit needs a new review');
  const done = run(w, { type: 'alex_review_submitted', note: 'approved on GitHub' });
  assert.deepEqual([done.phase, done.completion.kind], ['done', 'alex-review']);
});

test("Alex's own GitHub review, or the PR closing first, finishes a review-for-Alex record", () => {
  const inReview = run(build(), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'transition', to: 'implementation', owner: 'pr-1-trusted-review' },
    { type: 'implementation_done', head: 'aaa1111' });
  const waiting = run(inReview, { type: 'review_for_alex', head: 'aaa1111', result: 'clean', artifact: 'r.md', by: 'pr-1-trusted-review' });
  const reviewed = run(waiting, { type: 'alex_review_seen', review: { state: 'APPROVED', at: '2026-10-28T19:00:00Z', url: 'u' } });
  assert.deepEqual([reviewed.phase, reviewed.completion.kind, reviewed.completion.review.state], ['done', 'alex-review', 'APPROVED']);
  const merged = run(waiting, { type: 'alex_review_seen', closedAs: 'MERGED' });
  assert.deepEqual([merged.phase, merged.completion.kind], ['done', 'closed-before-alex-review']);
  assert.throws(() => run(inReview, { type: 'alex_review_seen', closedAs: 'MERGED' }), /trusted review/);
});

test('a merged PR closes the work as merged, only on a verified merge', () => {
  const w = run(build(), { type: 'transition', to: 'ready' });
  assert.throws(() => applyEvent(w, { type: 'merged', prs: [{ url: 'u', state: 'OPEN' }] }, ctx()), /merged/);
  const d = applyEvent(w, { type: 'merged', prs: [{ url: 'u', state: 'MERGED', mergedAt: '2026-10-28T20:00:00Z' }] }, ctx()).work;
  assert.deepEqual([d.phase, d.completion.kind, d.completion.prs[0].url], ['done', 'merged', 'u']);
  const waited = applyEvent({ ...w, waitingOn: { who: 'QA', what: 'x' } }, { type: 'merged', prs: [{ url: 'u', state: 'MERGED' }], outstanding: ['waiting on QA: x'] }, ctx()).work;
  assert.deepEqual([waited.phase, waited.waitingOn], ['done', null]);
  assert.match(waited.updates.at(-1).text, /merged past: waiting on QA: x/);
});

test('a new commit on a PR already marked ready stays in approval wait under the standing waiver; no internal review', () => {
  const standingWaiver = { by: 'Alex', reason: 'PR already marked ready', authorization: 'standing rule' };
  const w0 = { ...build({ links: { pr: 'u' } }), phase: 'awaiting_human_approval', head: 'aaa1111', headVerified: { via: 'github' }, approvalWait: { head: 'aaa1111', prUrl: 'u' }, internalReviewWaivers: [{ head: 'aaa1111', prUrl: 'u' }] };
  const w1 = observeHead(w0, { sha: 'bbb2222', via: 'github', isDraft: false }, ctx({ standingWaiver }));
  assert.deepEqual([w1.phase, w1.approvalWait.head, w1.internalReviewWaivers.at(-1).head, w1.requests.filter(r => r.type === 'review').length], ['awaiting_human_approval', 'bbb2222', 'bbb2222', 0]);
  const draft = observeHead(w0, { sha: 'bbb2222', via: 'github', isDraft: true }, ctx({ standingWaiver }));
  assert.equal(draft.phase, 'rereview', 'back to draft: it needs the internal review again before ready');
  assert.equal(draft.requests.filter(r => r.type === 'review').length, 0, 'no review request on a bare new commit; review comes when the worker reports done');
});

test('a PR link must be a pull request URL, so gates and correlation can match it', () => {
  assert.throws(() => updateWork(build(), { links: { pr: '8469' } }, ctx()), /pull request URL/);
});

test('a red build or a conflict at the head reopens reviewed work as fixes, once per commit', () => {
  const H = 'aaaaaaa1';
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  w = run(evidenced(run(w, { type: 'review', head: H, by: 'reviewer', result: 'clean' })), { type: 'mark_ready' });
  assert.equal(w.phase, 'ready_for_human');
  const red = observeHealth(w, { head: H, conflict: true, failing: ['ci/circleci: test'] }, ctx());
  assert.equal(red.phase, 'fixes');
  assert.deepEqual(red.findings.map(f => f.source.type), ['conflict', 'ci']);
  assert.ok(red.findings[0].source.at, 'a conflict records when it opened, so the audit can age it (W-1300)');
  assert.equal(observeHealth(w, { head: H, conflict: true, base: 'alex/stack/parent' }, ctx()).findings[0].source.base, 'alex/stack/parent', 'and which base it conflicts with');
  assert.equal(red.requests.at(-1).type, 'fixes');
  assert.equal(observeHealth(red, { head: H, conflict: true, failing: ['ci/circleci: test'] }, ctx()), red, 'the same commit is never assessed twice');
  assert.equal(observeHealth(w, { head: 'bbbbbbb2', failing: ['x'] }, ctx()), w, 'a read of another commit says nothing about this head');
});

test('work being built gets the health finding but keeps its phase', () => {
  const w = run(toImplementation(), { type: 'head', sha: 'ccccccc3' });
  const red = observeHealth(w, { head: 'ccccccc3', failing: ['Run JS/TS tests'] }, ctx());
  assert.equal(red.phase, 'implementation');
  assert.equal(red.findings.length, 1);
});

test('a blocked report records what it waits on; starting again clears it', () => {
  const w = run(build(), { type: 'assign', assignmentId: 'R1', kind: 'implementation', owner: 'sup: s', status: 'started', evidence: 'x' },
    { type: 'progress', assignmentId: 'R1', expectedVersion: 1, stage: 'blocked', waitingOn: 'TB-9', text: 'needs the field name' });
  assert.deepEqual([w.assignments[0].status, w.assignments[0].waitingOn], ['blocked', 'TB-9']);
  const again = run(w, { type: 'progress', assignmentId: 'R1', expectedVersion: 2, stage: 'started' });
  assert.deepEqual([again.assignments[0].status, again.assignments[0].waitingOn], ['started', null]);
});

test('a build record with no PR and no criteria closes on a resolve note; one with a PR goes through the ready gate', () => {
  const w = run(build({ criteria: [] }), { type: 'resolve', note: 'fixed in abc1234' });
  assert.deepEqual([w.phase, w.completion.kind], ['done', 'resolved']);
  assert.throws(() => run(build({ criteria: [], links: { pr: 'https://github.com/o/r/pull/1' } }), { type: 'resolve', note: 'x' }), /ready gate/);
});

test('resolving a record closes its open assignments with it', () => {
  let w = build({ criteria: [] });
  w = run(w, { type: 'assign', assignmentId: 'R1', kind: 'implementation', status: 'queued', owner: 'board lead', evidence: 'brief' });
  w = run(w, { type: 'resolve', note: 'fixed in abc1234' });
  assert.deepEqual([w.phase, w.assignments[0].status, w.assignments[0].history.at(-1).status], ['done', 'cancelled', 'queued']);
});

test('a reviewer asking for changes or opening threads on a tracked PR reopens it as fixes, once per review and thread (W-207, #8276)', () => {
  const H = 'aaaaaaa1';
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  w = run(evidenced(run(w, { type: 'review', head: H, by: 'reviewer', result: 'clean' })), { type: 'mark_ready' });
  const read = threads => ({ head: H, conflict: false, failing: [], changesRequested: [{ id: 'PRR_1', by: 'reviewer-sam', url: 'u1' }], threads });
  const t = id => ({ id, by: 'reviewer-sam', url: `https://x/${id}` });
  const fb = observeHealth(w, read([t('T1'), t('T2'), t('T3')]), ctx());
  assert.equal(fb.phase, 'fixes');
  assert.deepEqual(fb.findings.map(f => f.source.type), ['changes_requested', 'threads']);
  assert.equal(fb.requests.at(-1).type, 'fixes');
  assert.equal(observeHealth(fb, read([t('T1'), t('T2'), t('T3')]), ctx()), fb, 'the same review and threads are news once');
  const more = observeHealth(fb, read([t('T1'), t('T4')]), ctx());
  assert.deepEqual(more.findings.at(-1).source.ids, ['T4'], 'only the new thread is a new finding');
  assert.equal(observeHealth(w, { head: H, conflict: false, failing: [] }, ctx()), w, 'a read with no review data changes nothing (older rows)');
});

test("reviewer feedback is news even while GitHub's head is ahead of the record's; CI and conflicts still wait for the head (#8640, W-285)", () => {
  const H = 'aaaaaaa1', NEW = 'bbbbbbb2', after = ctx({ now: '2026-11-10T00:00:00.000Z' });
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  const read = { head: NEW, conflict: true, failing: ['ci/circleci: test'], changesRequested: [], threads: [{ id: 'T9', by: 'reviewer-jm', url: 'u' }], comments: [{ id: 'PRR_9', by: 'reviewer-jm', url: 'u2' }] };
  const fb = observeHealth(w, read, after);
  assert.deepEqual(fb.findings.map(f => f.source.type).sort(), ['comments', 'threads']);
  assert.equal(observeHealth(w, read, ctx({ now: '2026-11-09T00:00:00.000Z' })), w, 'rows logged before the change replay as before');
});

test('W-160 shape: findings given as plain text keep their text, and a later clean review at the same head settles them', () => {
  const H = 'aaaaaaa1', later = ctx({ now: '2026-11-06T00:00:00.000Z' });
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  w = applyEvent(w, { type: 'review', head: H, by: 'reviewer 1', result: 'findings', findings: ['Fixed (PR body): Risk 3 understated who is blocked.'] }, later).work;
  assert.equal(w.findings.at(-1).text, 'Fixed (PR body): Risk 3 understated who is blocked.');
  w = applyEvent(w, { type: 'review', head: H, by: 'reviewer 2', result: 'clean' }, later).work;
  assert.equal(w.findings.at(-1).status, 'resolved', 'the later clean review is the final word on this head');
});

test('declining a fixes request settles its open findings as accepted with the reason, so the record can move on (W-255: W-149 F5 "Good to merge?")', () => {
  const H = 'aaaaaaa1', at = now => ctx({ now });
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  w = applyEvent(w, { type: 'review', head: H, by: 'reviewer 1', result: 'findings', findings: ['a question for Alex, nothing to fix'] }, at('2026-11-06T20:00:00.000Z')).work;
  const fx = w.requests.at(-1).id, decline = { type: 'ack', requestId: fx, outcome: 'declined', by: 'sup: s', note: 'asks Alex whether to merge' };
  assert.equal(applyEvent(w, decline, at('2026-11-06T20:30:00.000Z')).work.findings.at(-1).status, 'open', 'replayed as recorded before the rule');
  const x = applyEvent(w, decline, at('2026-11-06T20:40:00.000Z')).work;
  assert.deepEqual([x.findings.at(-1).status, x.findings.at(-1).note], ['accepted', `Declined with ${fx} by sup: s: asks Alex whether to merge`]);
  assert.equal(stranded(x, '2026-11-06T20:40:00.000Z'), true, 'heal then moves it on');
});

test('declining a fixes request leaves a red-CI finding open: it settles only with its verdict or a fix (W-810: W-708 F71)', () => {
  const H = 'aaaaaaa1', at = now => ctx({ now });
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  w = applyEvent(w, { type: 'review', head: H, by: 'reviewer 1', result: 'findings', findings: ['held for Alex'] }, at('2026-12-04T18:00:00.000Z')).work;
  w = observeHealth(w, { head: H, failing: ['ci/circleci: feature-tests'] }, at('2026-12-04T18:25:53.000Z'));
  const fx = w.requests.at(-1).id, decline = { type: 'ack', requestId: fx, outcome: 'declined', by: 'sup: stream-1', note: 'Same as R21: nothing to fix' };
  const byType = x => Object.fromEntries(x.findings.map(f => [f.source?.type || 'review', f.status]));
  assert.deepEqual(byType(applyEvent(w, decline, at('2026-12-04T18:29:49.000Z')).work), { review: 'accepted', ci: 'accepted' }, 'replayed as recorded before the rule');
  const x = applyEvent(w, decline, at('2026-12-04T19:00:00.000Z')).work;
  assert.deepEqual(byType(x), { review: 'accepted', ci: 'open' });
  assert.ok(x.updates.some(u => /red CI\) stays open.*flake: <test>/.test(u.text)));
});

test('a fixes request acked "received" is settled by a later clean review at the head, so heal moves the record on (W-249: #8563 body-only fixes)', () => {
  const H = 'aaaaaaa1', at = now => ctx({ now });
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  w = applyEvent(w, { type: 'review', head: H, by: 'reviewer 1', result: 'findings', findings: ['PR body overstates scope'] }, at('2026-11-06T00:00:00.000Z')).work;
  const fx = w.requests.at(-1).id;
  w = applyEvent(w, { type: 'ack', requestId: fx, outcome: 'received', by: 'sup: s' }, at('2026-11-06T00:01:00.000Z')).work;
  assert.equal(stranded(w, '2026-11-06T20:00:00.000Z'), false, 'received: the stream is on it');
  w = applyEvent(w, { type: 'review', head: H, by: 'reviewer 2', result: 'clean' }, at('2026-11-06T19:36:00.000Z')).work;
  assert.equal(stranded(w, '2026-11-06T20:00:00.000Z'), true);
  assert.equal(applyEvent(w, { type: 'heal', isDraft: true }, at('2026-11-06T20:00:00.000Z')).work.phase, 'ready_for_human');
});

test('a merge hold waits on its PRs until each is released', () => {
  const held = run(build(), { type: 'hold', prs: ['#8606', '#8631'] }, { type: 'hold', prs: ['#8606'] });
  assert.deepEqual(held.externalDeps.map(d => d.pr), ['#8606', '#8631']);
  assert.deepEqual(run(held, { type: 'hold_released', pr: '#8606' }).externalDeps.map(d => d.pr), ['#8631']);
});

import { readFileSync } from 'node:fs';

import { skipNotes } from '../core/work.mjs';
test('a record the factory skips as excluded gets one note saying why', () => {
  const cfg = { exclude: ['W-9'] };
  const w = { id: 'W-9', phase: 'ready_for_human', links: { branch: 'alex/mutation-tester' }, updates: [] };
  assert.deepEqual(skipNotes({ 'W-9': w, 'W-1': { ...build(), links: {} } }, cfg).map(c => [c.target, c.payload.type]), [['W-9', 'note']]);
  const noted = { ...w, updates: [{ text: skipNotes({ 'W-9': w }, cfg)[0].payload.text }] };
  assert.deepEqual(skipNotes({ 'W-9': noted }, cfg), []);
});

test('Mutation-tester work is ordinary stream work; only a listed record is excluded', () => {
  const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
  assert.equal(trackOf({ id: 'W-1', links: { branch: 'alex/test-quality/mutation-gaps-3' } }, cfg), 'stream');
  assert.equal(trackOf({ id: 'W-9', links: {} }, { exclude: ['W-9'] }), 'excluded');
});

// Alex, 2026-11-09: one internal review per PR unless its history was rewritten (rebase or force push) since that review.
const CAP = '2026-11-10T09:00:00.000Z';
const capCtx = (over = {}) => ctx({ now: CAP, ...over });
const capRun = (w, ...events) => events.reduce((acc, e) => applyEvent(acc, e, capCtx(e.ctx)).work, w);
const reviewedAt = (result, findings) => capRun(updateWork(toImplementation(), { links: { pr: PR } }, ctx()),
  { type: 'head', sha: 'aaa1111' }, { type: 'implementation_done', head: 'aaa1111' }, { type: 'review', head: 'aaa1111', by: 'reviewer', result, findings });
const ghHead = (w, sha, status, isDraft = true) => observeHead(w, { sha, via: 'github', isDraft, ...(status ? { ancestry: { base: 'aaa1111', status } } : {}) }, capCtx({ by: 'github' }));

test('one internal review per PR: a push that descends from the reviewed head keeps it reviewed; a rewrite asks for one more', () => {
  const ready = reviewedAt('clean');
  assert.equal(ready.phase, 'ready_for_human');
  const pushed = ghHead(ready, 'bbb2222', 'ahead');
  assert.deepEqual([pushed.phase, gate(pushed).ok, pushed.requests.filter(r => r.type === 'review').length], ['ready_for_human', true, 1]);
  const rewritten = ghHead(ready, 'ccc3333', 'diverged');
  assert.equal(rewritten.phase, 'rereview');
  assert.match(gate(rewritten).reasons.join(' '), /No independent review at ccc3333/);
  // Before the cap date every new head needs its own review, so logged history replays unchanged.
  assert.equal(observeHead(ready, { sha: 'bbb2222', via: 'github', isDraft: true, ancestry: { base: 'aaa1111', status: 'ahead' } }, ctx()).phase, 'rereview');
});

// W-593 (Alex 11-19): a descending head re-reviews once the PR grew past min(30% of its size at the reviewed head, 1,000 lines).
const grownHead = (w, sha, grown, size, base = 'aaa1111') => observeHead(w, { sha, via: 'github', isDraft: true, ancestry: { base, status: 'ahead', grown, size, limit: Math.min(Math.ceil(size * 0.3), 1000) } }, capCtx({ by: 'github' }));
test('a descending push re-reviews once the PR has grown past 30% of its reviewed size or 1,000 lines, and a clean review moves the baseline (W-593)', () => {
  const ready = reviewedAt('clean');
  assert.equal(grownHead(ready, 'bbb2222', 299, 1000).phase, 'ready_for_human', 'under the threshold: no new review');
  const over = grownHead(ready, 'bbb2222', 300, 1000);
  assert.equal(over.phase, 'rereview', '30% of a 1,000-line PR');
  assert.match(over.updates.at(-1).text, /grew 300 lines, 30% since the reviewed aaa1111/);
  assert.match(gate(over).reasons.join(' '), /No independent review at bbb2222/);
  assert.equal(grownHead(ready, 'bbb2222', 1000, 100000).phase, 'rereview', '1,000 lines on a 100k-line PR');
  assert.equal(grownHead(ready, 'bbb2222', 999, 100000).phase, 'ready_for_human');
  const rereviewed = capRun(over, { type: 'review', head: 'bbb2222', by: 'reviewer', result: 'clean' });
  assert.equal(rereviewed.phase, 'ready_for_human');
  assert.equal(grownHead(rereviewed, 'ccc3333', 200, 1300, 'bbb2222').phase, 'ready_for_human', 'growth counts from the new reviewed head');
  // A head the worker reported first is assumed to descend; GitHub's read of its growth still sends it back.
  const reported = capRun(ready, { type: 'head', sha: 'bbb2222' });
  assert.equal(grownHead(reported, 'bbb2222', 400, 1000).phase, 'rereview');
});

test('a fix round that outgrows the reviewed PR gets a new review once its findings settle (W-593, the #8245 shape)', () => {
  const found = reviewedAt('findings', [{ text: 'nil guard' }]);
  const grown = grownHead(capRun(found, { type: 'head', sha: 'bbb2222' }), 'bbb2222', 400, 1000);
  assert.equal(grown.lineage.status, 'outgrown');
  const settled = capRun(grown, { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed in bbb2222' });
  assert.notEqual(settled.phase, 'ready_for_human');
  assert.equal(settled.requests.filter(r => r.type === 'review' && r.head === 'bbb2222').length, 1, 'a review of the grown head is requested');
});

test('a whole-PR review at the outgrown head is the new baseline: settling its findings never sends it back for another (W-839: W-753 #9326)', () => {
  const found = reviewedAt('findings', [{ text: 'nil guard' }]);
  const grown = grownHead(capRun(found, { type: 'head', sha: 'bbb2222' }), 'bbb2222', 400, 1000);
  const now = '2026-12-05T08:00:00.000Z', at = (w, e, over = {}) => applyEvent(w, e, capCtx({ now, ...over })).work;
  const whole = at(at(grown, { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed in bbb2222' }),
    { type: 'review', head: 'bbb2222', by: 'reviewer', result: 'findings', findings: [{ text: 'PR body step' }] });
  const settle = { type: 'finding', findingId: 'F2', status: 'resolved', note: 'body fixed' };
  const held = at(whole, settle, { openQuestions: 1 });
  assert.equal(held.phase, 'fixes', 'an open question holds it, but not as an outgrown PR');
  assert.doesNotMatch(held.updates.at(-1).text, /needs a new internal review/);
  assert.equal(at(whole, settle).phase, 'ready_for_human');
  assert.equal(applyEvent(whole, settle, capCtx({ openQuestions: 1 })).work.phase, 'rereview', 'logged history before the fix replays unchanged');
});

test('a fixes round reported done passes review only after GitHub reads its growth, and growth past the limit queues a whole-PR review (W-775: W-670 #160)', () => {
  const late = { now: '2026-12-03T18:00:00.000Z' };
  const lateRun = (w, ...events) => events.reduce((acc, e) => applyEvent(acc, e, capCtx(late)).work, w);
  const lateGh = (w, grown) => observeHead(w, { sha: 'bbb2222', via: 'github', isDraft: true, ancestry: { base: 'aaa1111', status: 'ahead', grown, size: 416, limit: 125 } }, capCtx({ ...late, by: 'github' }));
  const found = reviewedAt('findings', [{ text: 'wrong exclusion' }]);
  const settled = lateRun(found, { type: 'implementation_done', head: 'bbb2222' }, { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed in bbb2222' });
  assert.equal(settled.phase, 'fixes', 'no "internal review passed" on an assumed descent');
  assert.match(prReadyPreflight({ ...settled, phase: 'ready_for_human' }, { head: 'bbb2222', isDraft: true }, late).join(' '), /hasn't yet read how much bbb2222 grew/);
  const grown = lateGh(settled, 128);
  assert.equal(grown.phase, 'rereview');
  assert.equal(grown.requests.filter(r => r.type === 'review' && r.head === 'bbb2222').length, 1, 'the whole-PR review is requested');
  assert.equal(lateGh(settled, 40).phase, 'ready_for_human', 'under the limit it passes once read');
  // Already marked ready on an assumed descent (the 16:52 order): the growth read revokes the authorization and requests the review.
  const ready = { ...settled, phase: 'ready_for_human', prReadyAuth: { prUrl: PR, head: 'bbb2222' } };
  const revoked = lateGh(ready, 128);
  assert.deepEqual([revoked.phase, revoked.prReadyAuth, revoked.requests.filter(r => r.type === 'review' && r.head === 'bbb2222').length], ['rereview', null, 1]);
  // Left in rereview with no request (W-670 before this fix): the next settle requests it.
  const stuck = { ...grown, requests: grown.requests.filter(r => !(r.type === 'review' && r.head === 'bbb2222')) };
  assert.equal(lateRun(stuck, { type: 'note', text: 'x' }).requests.filter(r => r.type === 'review' && r.head === 'bbb2222').length, 1);
});

test('a reported head is assumed to descend until GitHub shows otherwise', () => {
  const ready = reviewedAt('clean');
  const reported = capRun(ready, { type: 'head', sha: 'bbb2222' });
  assert.equal(reported.phase, 'ready_for_human');
  assert.equal(ghHead(reported, 'bbb2222', 'diverged').phase, 'rereview');
  assert.equal(ghHead(reported, 'bbb2222', 'ahead').phase, 'ready_for_human');
});

test('a fixes round after the one review is not re-reviewed: settling its findings marks it ready', () => {
  const found = reviewedAt('findings', [{ text: 'nil guard' }]);
  assert.equal(found.phase, 'fixes');
  const fixed = capRun(found, { type: 'implementation_done', head: 'bbb2222' });
  assert.deepEqual([fixed.phase, fixed.requests.filter(r => r.type === 'review').length], ['fixes', 1], 'no second review request');
  assert.equal(stranded(fixed, CAP), false, 'waiting on the supervisor to settle findings, not stranded');
  const settled = capRun(fixed, { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed in bbb2222' });
  assert.deepEqual([settled.phase, gate(settled).ok], ['ready_for_human', true]);
  // Settled while the fixes assignment is still running: its done goes straight to ready.
  const working = capRun(found, { type: 'assign', assignmentId: 'A1', kind: 'fixes', owner: 'sup: x', status: 'started', evidence: 'x' },
    { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed in bbb2222' });
  assert.equal(working.phase, 'fixes');
  const a = working.assignments.at(-1);
  assert.equal(capRun(working, { type: 'assignment_done', assignmentId: 'A1', expectedVersion: a.version, head: 'bbb2222' }).phase, 'ready_for_human');
});

test('a ready PR never internally reviewed gets a review: no waiver route after the cap date', () => {
  const pr = { url: PR, state: 'OPEN', isDraft: false, head: 'aaa1111' };
  const waiting = { ...capRun(updateWork(toImplementation(), { links: { pr: PR } }, ctx()), { type: 'head', sha: 'aaa1111' }), phase: 'rereview', headVerified: { via: 'github', sha: 'aaa1111' } };
  const waiver = { by: 'Alex', reason: 'ready', authorization: 'standing' };
  assert.throws(() => applyEvent(waiting, { type: 'await_approval', head: 'aaa1111', evidence: 'gh', waiver }, capCtx({ verifiedPrs: [pr] })), /No internal-review waiver/);
  const old = { ...waiting, phase: 'awaiting_human_approval', approvalWait: { head: 'aaa1111', prUrl: PR }, internalReviewWaivers: [{ head: 'aaa1111', prUrl: PR }] };
  const moved = observeHead(old, { sha: 'bbb2222', via: 'github', isDraft: false }, capCtx({ by: 'github', standingWaiver: waiver }));
  assert.equal(moved.phase, 'rereview');
  // Reviewed once: a new commit on the ready PR stays waiting for human approval.
  const approved = { ...reviewedAt('clean'), phase: 'awaiting_human_approval', approvalWait: { head: 'aaa1111', prUrl: PR }, headVerified: { via: 'github', sha: 'aaa1111' } };
  const next = ghHead(approved, 'bbb2222', 'ahead', false);
  assert.deepEqual([next.phase, next.approvalWait?.head], ['awaiting_human_approval', 'bbb2222']);
});

test('Alex approving a new PR records it on the record once; a record that already has its PR has nothing to approve', () => {
  const r = build({ source: { type: 'manual' } });
  const ok = applyEvent(r, { type: 'pr_approved' }, ctx({ by: 'Alex (dashboard)' })).work;
  assert.equal(ok.prApproval.by, 'Alex (dashboard)');
  assert.throws(() => applyEvent(ok, { type: 'pr_approved' }, ctx()), /already approved/);
  assert.throws(() => applyEvent(build({ links: { pr: PR } }), { type: 'pr_approved' }, ctx()), /already has its PR/);
});

test("a record whose only work was cancelled, with no PR, can still be withdrawn (W-298: Alex chose status quo after R1 was cancelled)", () => {
  let w = run(build(), { type: 'assign', assignmentId: 'R1', kind: 'implementation', owner: 'sup: s', status: 'started', evidence: 'x' });
  w = run(w, { type: 'cancel_assignment', assignmentId: 'R1', expectedVersion: 1, evidence: 'Alex: status quo (TB-195 d)' });
  const later = ctx({ now: '2026-11-10T00:00:00.000Z' });
  assert.equal(applyEvent(w, { type: 'withdraw', note: "Won't build: TB-195 d" }, later).work.phase, 'cancelled');
  assert.throws(() => applyEvent(w, { type: 'withdraw', note: 'x' }, ctx({ now: '2026-11-09T00:00:00.000Z' })), /can't be withdrawn/, 'rows logged before the change replay as before');
  const done = run(build(), { type: 'assign', assignmentId: 'R1', kind: 'implementation', owner: 'sup: s', status: 'started', evidence: 'x' });
  assert.throws(() => applyEvent(done, { type: 'withdraw', note: 'x' }, later), /can't be withdrawn/, 'live work still can not');
});

test("a head on a replacement PR is never assumed to descend from a review of the old PR: it gets its own internal review (W-374: #8694 -> hotfix #8707)", () => {
  const ready = reviewedAt('clean');
  const late = { now: '2026-11-11T09:00:00.000Z' };
  const swapped = updateWork(updateWork(ready, { links: { pr: null } }, capCtx(late)), { links: { pr: 'https://github.com/acme-org/app/pull/8707' } }, capCtx(late));
  const reported = capRun(swapped, { type: 'head', sha: 'ddd4444', ctx: late });
  assert.equal(reported.phase, 'rereview');
  assert.notEqual(reported.lineage?.status, 'assumed');
  assert.equal(capRun(ready, { type: 'head', sha: 'ddd4444' }).phase, 'ready_for_human', 'same PR: still assumed until GitHub says otherwise');
});

test('a merge closes its record and the jobs still running on it, so no stale worker-stop notice follows (W-462: W-194 R10)', () => {
  const at = { now: '2026-11-13T01:00:00.000Z' };
  const w = { ...build(), phase: 'fixes', assignments: [{ id: 'R10', kind: 'fixes', status: 'started', version: 1, owner: 'sup: stream-1', history: [] }] };
  const d = applyEvent(w, { type: 'merged', prs: [{ url: 'u', state: 'MERGED' }] }, ctx(at)).work;
  assert.deepEqual([d.phase, d.assignments[0].status], ['done', 'cancelled']);
  assert.match(d.updates.at(-1).text, /R10 cancelled: its PR merged while it ran/);
  assert.equal(applyEvent(w, { type: 'merged', prs: [{ url: 'u', state: 'MERGED' }] }, ctx({ now: '2026-11-12T23:37:19.422Z' })).work.assignments[0].status, 'started', 'replay: earlier merges as they were');
});

test('a review assignment run on a queued PR record (reviving a draft) records its review and takes the normal ready path (W-485: W-140)', () => {
  const H = '3bb09501777b3f6d1b2482dd312b945747ef9407';
  let w = { ...build({ links: { pr: 'https://github.com/acme-org/app/pull/8473' } }), criteria: [] };
  w = run(w, { type: 'transition', to: 'ready' }, { type: 'head', sha: H },
    { type: 'assign', assignmentId: 'R1', kind: 'review', status: 'started', owner: 'sup: stream-2', evidence: 'revive 8473' });
  assert.equal(w.phase, 'queued');
  w = run(w, { type: 'assignment_done', assignmentId: 'R1', expectedVersion: 1, head: H },
    { type: 'review', head: H, by: 'sbx: stream-2 internal-review', result: 'clean', link: '/r.md' });
  assert.equal(w.reviews.at(-1).result, 'clean');
  assert.equal(w.phase, 'ready_for_human');
});

test('a queued record with no review assignment still refuses a review', () => {
  const w = run({ ...build({ links: { pr: 'https://github.com/acme-org/app/pull/1' } }), criteria: [] }, { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'head', sha: 'aaaaaaa1' });
  assert.throws(() => applyEvent(w, { type: 'review', head: 'aaaaaaa1', by: 'r', result: 'clean' }, ctx()), /isn't waiting for review/);
});

test('recording a review settles the review request it answers, so it never sits unacked (W-502: W-221 R2 and seven more)', () => {
  const at = now => ({ ctx: { now } });
  const w = run(toImplementation(), { type: 'implementation_done', head: 'aaa', ...at('2026-11-16T20:00:00.000Z') });
  assert.equal(w.requests.find(r => r.type === 'review').ack, null);
  const after = run(w, { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean', ...at('2026-11-16T20:00:05.000Z') });
  assert.deepEqual(after.requests.find(r => r.type === 'review').ack, { by: 'test', outcome: 'done', note: 'Settled by the review at aaa.', at: '2026-11-16T20:00:05.000Z' });
  const before = run(w, { type: 'review', head: 'aaa', by: 'reviewer', result: 'clean', ...at('2026-11-12T18:01:57.769Z') });
  assert.equal(before.requests.find(r => r.type === 'review').ack, null, 'a replayed review from before the change leaves the request as it was');
});

test("work Alex asks for, queued on a record held \"deferred to alex\", lifts that hold, so the ready gate doesn't later fail on it (W-504: W-376)", () => {
  const held = run(build(), { type: 'hold', deferred: 'alex', ctx: { now: '2026-11-16T20:00:00.000Z' } });
  assert.deepEqual(held.externalDeps.map(d => d.text), ['deferred to alex']);
  const assign = by => ({ type: 'assign', assignmentId: 'R1', kind: 'implementation', status: 'queued', evidence: 'Alex: "I want to catch up 8283 to main"', ctx: { now: '2026-11-16T20:01:00.000Z', by } });
  const lifted = run(held, assign('local-head'));
  assert.deepEqual(lifted.externalDeps, []);
  assert.match(lifted.updates.map(u => u.text).join("\n"), /Hold released: deferred to alex.*I want to catch up 8283/);
  assert.deepEqual(run(held, assign('sup: host')).externalDeps.map(d => d.text), ['deferred to alex'], "a supervisor's assign isn't Alex's say-so");
  const product = run(build(), { type: 'hold', deferred: 'product', ctx: { now: '2026-11-16T20:00:00.000Z' } });
  assert.deepEqual(run(product, assign('local-head')).externalDeps.map(d => d.text), ['deferred to product'], 'only a hold deferred to Alex');
});

test('an in-scope finding on a built PR nobody is working opens a fixes round, never an idle rereview (W-511: W-80, W-162)', () => {
  const find = now => ({ type: 'discovery', inScope: true, text: 'CI unit-tests: intersection_spec.rb:166 fails only on this PR', ctx: { now } });
  const w = run(readyPr(), find('2026-11-16T21:00:00.000Z'));
  assert.equal(w.phase, 'fixes');
  const r = w.requests.at(-1);
  assert.deepEqual([r.type, r.ack, r.head], ['fixes', null, 'aaa']);
  assert.equal(run(readyPr(), find('2026-11-16T19:51:41.000Z')).requests.filter(x => x.type === 'fixes').length, 0, 'replayed from before the change: as it was');
});

test('a merge settles every request still pending on the record, so none sits unacked on finished work (W-514: W-235 R10, W-463 R8)', () => {
  const w = { ...readyPr(), phase: 'fixes', requests: [...readyPr().requests, { id: 'R10', type: 'fixes', at: 'x', by: 'github', delivery: 'pending', ack: null, head: 'aaa' }] };
  const merged = now => applyEvent(w, { type: 'merged', prs: [{ url: PR, state: 'MERGED' }] }, ctx({ now, by: 'github' })).work;
  assert.deepEqual(merged('2026-11-16T21:30:00.000Z').requests.find(r => r.id === 'R10').ack, { by: 'github', outcome: 'done', note: 'Settled: the PR merged.', at: '2026-11-16T21:30:00.000Z' });
  assert.equal(merged('2026-11-16T20:34:00.000Z').requests.find(r => r.id === 'R10').ack, null, 'replayed from before the change: as it was');
});

// Alex 11-16 hard rule (W-519): a PR body links only the Teamwork task the PR completes; others are mentioned as plain text.
test("a PR body linking a Teamwork task the record doesn't complete opens one finding, resolved once the link is gone", () => {
  const T = '2026-11-16T22:30:00.000Z', c = { now: T, by: 'github' };
  const w = { ...readyPr(), source: { type: 'teamwork', key: 'tw-41384303' }, head: 'aaa' };
  const one = observeHealth(w, { head: 'aaa', conflict: false, failing: [], prBodyTasks: ['41384303', '41384290'] }, c);
  const f = one.findings.at(-1);
  assert.deepEqual([f.status, f.source.type, f.source.ids], ['open', 'pr_body', ['41384290']]);
  assert.match(f.text, /links Teamwork task 41384290, which this PR doesn't complete.*plain text/);
  assert.equal(observeHealth(one, { head: 'aaa', conflict: false, failing: [], prBodyTasks: ['41384303', '41384290'] }, c), one, 'said once');
  const fixed = observeHealth(one, { head: 'aaa', conflict: false, failing: [], prBodyTasks: ['41384303'] }, c);
  assert.equal(fixed.findings.at(-1).status, 'resolved');
});

test('a PR-body link set a supervisor accepted is not raised again at later heads, only when the linked set changes (W-776: W-708 #9185)', () => {
  const c = { now: '2026-12-03T19:00:00.000Z', by: 'github' }, w = { ...readyPr(), source: { type: 'pr', key: 'app-77' }, links: { pr: PR }, head: 'aaa' };
  const read = (x, head, tasks) => observeHealth({ ...x, head }, { head, conflict: false, failing: [], prBodyTasks: tasks }, c);
  const raised = read(w, 'aaa', ['111', '222']);
  const accepted = { ...raised, findings: raised.findings.map(f => f.source?.type === 'pr_body' ? { ...f, status: 'accepted', note: 'the PR completes both' } : f) };
  const later = read(accepted, 'bbb', ['111', '222']);
  assert.equal(later.findings.filter(f => f.status === 'open').length, 0, 'same set at a new head: still accepted');
  assert.deepEqual(read(accepted, 'bbb', ['111', '333']).findings.at(-1).source.ids, ['111', '333'], 'a different set is raised');
});

test("with no task of its own a record's single linked task is taken as its own; two or more are flagged", () => {
  const c = { now: '2026-11-16T22:30:00.000Z', by: 'github' }, w = { ...readyPr(), source: { type: 'pr', key: 'app-77' }, links: { pr: PR }, head: 'aaa' };
  assert.equal(observeHealth(w, { head: 'aaa', conflict: false, failing: [], prBodyTasks: ['111'] }, c), w);
  assert.match(observeHealth(w, { head: 'aaa', conflict: false, failing: [], prBodyTasks: ['111', '222'] }, c).findings.at(-1).text, /links 2 Teamwork tasks \(111, 222\).*only the one it completes/);
});

test('a fixes job queued on a built PR waiting for approval moves it to fixes and asks for the round, so it enters the factory queue (W-533)', () => {
  const T = '2026-11-17T23:30:00.000Z';
  const w = run({ ...readyPr(), phase: 'awaiting_human_approval' }, { type: 'assign', assignmentId: 'R9', kind: 'fixes', status: 'queued', evidence: 'Alex: merge origin/main, the red is stale main', ctx: { now: T, by: 'local-head' } });
  assert.equal(w.phase, 'fixes');
  const r = w.requests.at(-1);
  assert.deepEqual([r.type, r.ack, r.head], ['fixes', null, w.head]);
  assert.equal(w.assignments.at(-1).status, 'queued', 'the supervisor starts the job it was given');
  const before = run({ ...readyPr(), phase: 'awaiting_human_approval' }, { type: 'assign', assignmentId: 'R9', kind: 'fixes', status: 'queued', evidence: 'x', ctx: { now: '2026-11-17T21:00:00.000Z', by: 'local-head' } });
  assert.deepEqual([before.phase === 'fixes', before.requests.filter(r => r.type === 'fixes').length], [false, 0], 'replayed from before the change: no round opened');
});

// W-595 (#8245): a reviewer's blocker arrived while R22/R23 ran on the record and waited ~19 h for R24.
test("a reviewer's blocker joins the record's running round now, and that round can't be recorded done while it's open (W-595)", async () => {
  const LATE = { now: '2026-11-20T01:00:00.000Z' }, H = 'aaa1111';
  const found = reviewedAt('findings', [{ text: 'nil guard' }]);
  const running = capRun(found, { type: 'assign', assignmentId: 'A1', kind: 'fixes', owner: 'sup: x', status: 'started', evidence: 'x', ctx: LATE });
  const read = over => ({ head: H, conflict: false, failing: [], changesRequested: [], threads: [], ...over });
  const blocked = observeHealth(running, read({ changesRequested: [{ id: 'PRR_9', by: 'jmcdonald-ut', url: 'u9' }] }), capCtx(LATE));
  const f = blocked.findings.at(-1);
  assert.equal(f.source.joins, 'A1', 'it joins the running round');
  assert.match(blocked.updates.at(-1).text, new RegExp(`${f.id} joins the running A1`));
  const a = blocked.assignments.at(-1);
  assert.throws(() => capRun(blocked, { type: 'assignment_done', assignmentId: 'A1', expectedVersion: a.version, head: H, ctx: LATE }), new RegExp(`${f.id}.*open`));
  const settled = capRun(blocked, { type: 'finding', findingId: f.id, status: 'resolved', note: 'fixed in bbb2222', ctx: LATE });
  assert.doesNotThrow(() => capRun(settled, { type: 'assignment_done', assignmentId: 'A1', expectedVersion: a.version, head: H, ctx: LATE }));
  const { inboxCommands } = await import('../core/inbox.mjs');
  const told = inboxCommands({ work: { 'W-1': { ...blocked, stream: 'sup: x' } }, questions: {}, messages: {}, notifications: {} }, { supervisors: ['sup: x'], seats: [] }, null).cmds
    .filter(c => c.payload.about?.blocker);
  assert.deepEqual(told.map(c => [c.payload.to, c.payload.about.blocker]), [['sup: x', `W-1/${f.id}`]]);
  assert.match(told[0].payload.text, /fold it into A1 now/);
  // Not blockers: a bot's thread, CI, and anything from before the rule.
  assert.equal(observeHealth(running, read({ threads: [{ id: 'T9', by: 'chatgpt-codex-connector', url: 'u', bot: true }] }), capCtx(LATE)).findings.at(-1).source.joins, undefined);
  assert.equal(observeHealth(running, read({ failing: ['rspec'] }), capCtx(LATE)).findings.at(-1).source.joins, undefined);
  assert.equal(observeHealth(running, read({ changesRequested: [{ id: 'PRR_9', by: 'x', url: 'u' }] }), capCtx()).findings.at(-1).source.joins, undefined);
});

test("a record with a reviewer's open blocker goes ahead of ordinary work, after hotfixes (W-595)", async () => {
  const { queueOrder } = await import('../core/work.mjs');
  const blocker = { status: 'open', source: { type: 'changes_requested', at: '2026-11-20T01:00:00.000Z' } };
  const order = [{ id: 'W-1', priority: 3 }, { id: 'W-9', priority: 3, findings: [blocker] }, { id: 'W-12', priority: 3, links: { branch: 'hotfix/x' } }].sort(queueOrder).map(w => w.id);
  assert.deepEqual(order, ['W-12', 'W-9', 'W-1']);
  assert.deepEqual([{ id: 'W-1' }, { id: 'W-9', findings: [{ ...blocker, status: 'resolved' }] }].sort(queueOrder).map(w => w.id), ['W-1', 'W-9'], 'a settled blocker no longer counts');
});

// W-596 (#8245): "an Ability or lookup per row" came back 5 times because each round patched only the named call site.
// W-817 (12-04): briefed in every fixes request, no longer a gate on done.
test("every fixes request asks for a same-shape sweep, with no required report format (W-596, W-817)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const rec = { id: 'W-1', title: 'T', phase: 'fixes', head: 'h1', stream: 'sup: x', requests: [{ id: 'R1', type: 'fixes', head: 'h1', ack: null }], assignments: [], findings: [] };
  const [m] = inboxCommands({ work: { 'W-1': rec }, questions: {}, messages: {}, notifications: {} }, { supervisors: ['sup: x'], seats: [] }, null).cmds;
  assert.match(m.payload.text, /Same class \(W-596\): for each item .* same shape .* or say why leaving them is the better call\./);
  assert.doesNotMatch(m.payload.text, /done needs|report\.sameClass/);
});

test('a same-class report, when given, is kept on the exit report and shown in its note (W-817)', async () => {
  const { openStore } = await import('../core/store.mjs');
  const s = openStore(':memory:'), c = { now: '2026-12-04T21:00:00.000Z', by: 'sup: x' };
  const id = s.append({ kind: 'create', payload: { title: 'x' } }, c).id;
  s.append({ kind: 'event', target: id, payload: { type: 'exit_report', changed: 'a', proven: 'b', unverified: 'nothing', risk: 'low', sameClass: 'F1: 3 more per-row lookups, fixed all 3.' } }, c);
  assert.equal(s.state.work[id].reports[0].sameClass, 'F1: 3 more per-row lookups, fixed all 3.');
  assert.match(s.state.work[id].updates.at(-1).text, /Risk: low Same class: F1: 3 more per-row lookups, fixed all 3\.$/);
});

// W-598: sup: stream-2 (Codex) has no CircleCI tools, so W-77 R25 parked on F42 it couldn't read.
test('the factory attaches the failing tests per CircleCI job to the open CI finding, once, whatever the seat can read (W-598)', () => {
  const H = 'aaaaaaa1';
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  const red = observeHealth(w, { head: H, conflict: false, failing: ['ci/circleci: test', 'ci/circleci: unit-tests'] }, ctx());
  const ciTests = { 'ci/circleci: unit-tests': ['spec/models/a_spec.rb::A works', 'spec/models/b_spec.rb::B works'], 'ci/circleci: test': null };
  const told = observeHealth(red, { head: H, conflict: false, failing: ['ci/circleci: unit-tests'], inherited: ['ci/circleci: test'], ciTests }, ctx());
  const f = told.findings.find(x => x.source.type === 'ci');
  assert.deepEqual(f.source.tests, ciTests);
  assert.match(f.text, /Failing tests, read by the factory from CircleCI: ci\/circleci: unit-tests: spec\/models\/a_spec\.rb::A works, spec\/models\/b_spec\.rb::B works; ci\/circleci: test: failed before any test ran/);
  assert.match(told.updates.at(-1).text, new RegExp(`${f.id} now lists its failing tests`));
  assert.equal(observeHealth(told, { head: H, conflict: false, failing: ['ci/circleci: unit-tests'], ciTests }, ctx()), told, 'once');
  assert.equal(observeHealth(red, { head: 'bbbbbbb2', failing: [], ciTests }, ctx()).findings.find(x => x.source.type === 'ci').source.tests, undefined, 'only the finding at that head');
});

test('W-883: from its start, the CI finding also carries CircleCI\'s failure message per test', () => {
  const H = 'aaaaaaa1', late = ctx({ now: '2026-12-07T21:30:00.000Z' });
  const w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  const red = observeHealth(w, { head: H, conflict: false, failing: ['ci/circleci: test'] }, late);
  const args = { head: H, conflict: false, failing: ['ci/circleci: test'], ciTests: { 'ci/circleci: test': ['spec/a_spec.rb::x'] }, ciMessages: { 'spec/a_spec.rb::x': 'Mysql2::Error: You have an error in your SQL syntax\n  # ./lib/a.rb:44' } };
  const f = observeHealth(red, args, late).findings.find(x => x.source.type === 'ci');
  assert.deepEqual(f.source.messages, args.ciMessages);
  assert.match(f.text, /Failure messages: spec\/a_spec\.rb::x: "Mysql2::Error: You have an error in your SQL syntax"\./);
  assert.equal(observeHealth(red, args, ctx({ now: '2026-12-07T20:00:00.000Z' })).findings.find(x => x.source.type === 'ci').source.messages, undefined, 'history before the change folds as it did');
});

test("a park its job's worker or supervisor set during the job clears when the job is recorded done, so the next round dispatches (W-624: W-610)", () => {
  const at = h => ({ now: `2026-11-21T${h}:00:00.000Z`, by: 'sup: stream-1' });
  const started = run(build(), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'assign', assignmentId: 'R1', kind: 'implementation', owner: 'sbx: stream-1', status: 'started', evidence: 'brief', ctx: at('10') });
  const parked = run(started, { type: 'wait', who: 'sup: stream-1 to pick a failure-path option (A/B/C)', what: 'A, B or C', evidence: 'worker asked', actor: 'other', ctx: { ...at('11'), by: 'sbx: stream-1' } });
  assert.ok(parked.waitingOn);
  const a = parked.assignments.at(-1);
  const done = run(parked, { type: 'assignment_done', assignmentId: 'R1', expectedVersion: a.version, head: 'aaa1111', ctx: at('12') });
  assert.equal(done.waitingOn, null);
  assert.match(done.updates.map(u => u.text).join('\n'), /no longer waiting on sup: stream-1 to pick.*R1 is done/i);
  const other = run(started, { type: 'wait', who: 'TB-9', what: 'Alex', evidence: 'x', ctx: { ...at('11'), by: 'factory lead' } });
  assert.ok(run(other, { type: 'assignment_done', assignmentId: 'R1', expectedVersion: other.assignments.at(-1).version, head: 'aaa1111', ctx: at('12') }).waitingOn, "someone else's park stays");
});

test('once a PR outgrew its reviewed head, a later head with less measured growth still needs the new review (W-646: a main merge into #8245 cut 977 lines to 359)', () => {
  const late = { now: '2026-11-21T05:00:00.000Z', by: 'github' };
  const grow = (w, sha, grown) => observeHead(w, { sha, via: 'github', isDraft: true, ancestry: { base: 'aaa1111', status: 'ahead', grown, size: 2361, limit: 709 } }, ctx(late));
  const over = grow(reviewedAt('clean'), 'bbb2222', 977);
  assert.equal(over.phase, 'rereview');
  const merged = grow(over, 'ccc3333', 359);
  assert.deepEqual([merged.phase, merged.lineage.status, gate(merged, late).ok], ['rereview', 'outgrown', false]);
  assert.match(merged.updates.at(-1).text, /grew 977 lines, 41% since the reviewed aaa1111/);
});

test('a record reviewed clean at its head and held only by its gate waits on the hold, not on another review, and moves on when the hold lifts (W-728: W-634 R4, R5)', () => {
  const H = 'aaaaaaa1', at = now => ctx({ now }), T = '2026-12-02T00:00:00.000Z';
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H });
  w = updateWork(w, { externalDeps: [{ ref: 'review 2026-12-07', text: 'review by 2026-12-07 (local-head)' }] }, at(T));
  w = applyEvent(w, { type: 'ack', requestId: w.requests.at(-1).id, outcome: 'received', by: 'sup: s' }, at('2026-12-01T23:59:00.000Z')).work;
  w = applyEvent(w, { type: 'review', head: H, by: 'reviewer', result: 'clean' }, at(T)).work;
  assert.equal(stranded(w, T), true, 'stranded as W-634 was');
  assert.equal(heldReviewed(w, { now: T }), true);
  w = updateWork(w, { externalDeps: [] }, at(T));
  assert.equal(heldReviewed(w, { now: T }), false);
  assert.equal(w.phase, 'ready_for_human', 'the lifted hold moves it on by itself');
});

test("a stranded record waits on an open question only when every open finding is held on it (W-773: W-708 F48/F49 vs TB-310)", () => {
  const f = (id, heldOn) => ({ id, status: 'open', ...(heldOn ? { heldOn } : {}) });
  const ctx = { openQuestions: 1, openQuestionIds: ['TB-310'] };
  assert.equal(waitsOnQuestion({ findings: [f('F47', 'TB-310'), f('F48'), f('F49')] }, ctx), false);
  assert.equal(waitsOnQuestion({ findings: [f('F47', 'TB-310')] }, ctx), true);
  assert.equal(waitsOnQuestion({ findings: [] }, ctx), true, 'with nothing to fix it still waits on the answer');
  assert.equal(waitsOnQuestion({ findings: [f('F48')] }, { openQuestions: 0, openQuestionIds: [] }), false);
});

test('W-829: a push to a record waiting for review keeps one pending review request, at the new head', () => {
  const later = { now: '2026-12-05T04:00:00.000Z' };
  let w = run(toImplementation(), { type: 'implementation_done', head: 'aaa1111', ctx: later });
  for (const sha of ['bbb2222', 'ccc3333']) w = run(w, { type: 'head', sha, ctx: later }, { type: 'request_review', evidence: 'pushed', ctx: later });
  const pending = w.requests.filter(r => r.type === 'review' && !r.ack);
  assert.deepEqual(pending.map(r => r.head), ['ccc3333']);
  assert.match(w.requests.find(r => r.head === 'aaa1111').ack.note, /Superseded by R\d+ at bbb2222/);
});

test('W-842: a review whose findings the round already fixed records them settled and queues no fixes round', () => {
  const now = '2026-12-05T10:00:00.000Z';
  const inReview = run(toImplementation(), { type: 'implementation_done', head: 'aaa1111', ctx: { now } });
  const fixed = run(inReview, { type: 'review', head: 'aaa1111', by: 'reviewer', result: 'findings', ctx: { now },
    findings: [{ text: 'nil guard', status: 'resolved', note: 'fixed at aaa1111' }, { text: 'naming', status: 'accepted', note: 'out of scope' }] });
  assert.deepEqual(fixed.findings.map(f => f.status), ['resolved', 'accepted']);
  assert.equal(fixed.requests.filter(r => r.type === 'fixes').length, 0);
  assert.notEqual(fixed.phase, 'fixes');
  const mixed = run(inReview, { type: 'review', head: 'aaa1111', by: 'reviewer', result: 'findings', ctx: { now },
    findings: [{ text: 'nil guard', status: 'resolved', note: 'fixed at aaa1111' }, 'still broken'] });
  assert.deepEqual([mixed.phase, mixed.requests.filter(r => r.type === 'fixes').length], ['fixes', 1], 'one open finding still needs the round');
  assert.throws(() => run(inReview, { type: 'review', head: 'aaa1111', by: 'reviewer', result: 'findings', ctx: { now }, findings: [{ text: 'x', status: 'resolved' }] }), /needs a note/);
});

test('a fixes request a later round settled tells its supervisor, and its decline settles only its own findings (W-991: W-760 R4)', () => {
  const H1 = 'a71c77f6', H2 = '1759db7c', at = now => ctx({ now }), S1 = 'sup: stream-1';
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H1 });
  w = observeHealth(w, { head: H1, conflict: true }, at('2026-12-10T13:00:00.000Z'));
  const r4 = w.requests.at(-1);
  assert.deepEqual(r4.findings, [w.findings.at(-1).id]);
  w = applyEvent(w, { type: 'ack', requestId: r4.id, outcome: 'received', by: S1 }, at('2026-12-10T13:01:00.000Z')).work;
  assert.deepEqual(settledRequests({ 'W-1': w }), [], 'its conflict is still open');
  w = observeHead(w, { sha: H2, via: 'github' }, at('2026-12-10T13:20:00.000Z'));
  const [told] = settledRequests({ 'W-1': w }, l => l === S1 ? 'sbx: stream-1' : null);
  assert.deepEqual([told.request, told.to, told.findings[0].status], [r4.id, S1, 'resolved']);
  w = observeHealth(w, { head: H2, conflict: true }, at('2026-12-10T13:21:00.000Z'));
  const f7 = w.findings.at(-1);
  const declined = applyEvent(w, { type: 'ack', requestId: r4.id, outcome: 'declined', by: S1, note: 'superseded' }, at('2026-12-10T13:30:00.000Z')).work;
  assert.equal(declined.findings.find(f => f.id === f7.id).status, 'open', 'the newer conflict stays with its own round');
  const ran = { ...w, assignments: [...w.assignments, { id: 'R9', kind: 'fixes', owner: 'sbx: stream-1', status: 'started', at: '2026-12-10T13:02:00.000Z' }] };
  assert.deepEqual(settledRequests({ 'W-1': ran }, l => l === S1 ? 'sbx: stream-1' : null), [], 'its own stream took a round after the ack');
});

test('declining a fixes request leaves open a finding a later fixes request still carries (W-1290: W-1006 R10 accepted F17 that R11 carries)', () => {
  const H1 = 'a71c77f6', at = now => ctx({ now }), S1 = 'sup: stream-2';
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H1 });
  w = observeHealth(w, { head: H1, conflict: true }, at('2026-12-17T16:00:00.000Z'));
  const r10 = w.requests.at(-1), [f17] = r10.findings;
  w = applyEvent(w, { type: 'ack', requestId: r10.id, outcome: 'received', by: S1 }, at('2026-12-17T16:01:00.000Z')).work;
  w = observeHealth(w, { head: H1, conflict: true, failing: ['Run JS/TS tests'] }, at('2026-12-17T16:10:00.000Z'));
  const r11 = w.requests.at(-1);
  assert.notEqual(r11.id, r10.id);
  assert.ok(r11.findings.includes(f17), 'the later round carries it');
  const decline = { type: 'ack', requestId: r10.id, outcome: 'declined', by: S1, note: 'Duplicate scope: R11 covers it' };
  assert.equal(applyEvent(w, decline, at('2026-12-17T16:30:00.000Z')).work.findings.find(f => f.id === f17).status, 'accepted', 'replayed as recorded before the rule');
  assert.equal(applyEvent(w, decline, at('2026-12-17T17:29:03.446Z')).work.findings.find(f => f.id === f17).status, 'open');
});

test('a declined fixes request still settles a finding that joined it with no request of its own, and settling without a new head sends no notice (W-991)', () => {
  const H1 = 'a71c77f6', at = now => ctx({ now }), S1 = 'sup: stream-1';
  let w = run(updateWork(build(), { links: { pr: PR } }, ctx()), { type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' },
    { type: 'transition', to: 'implementation', owner: 'sbx: s' }, { type: 'implementation_done', head: H1 });
  w = observeHealth(w, { head: H1, conflict: true }, at('2026-12-10T13:00:00.000Z'));
  const r = w.requests.at(-1);
  w = { ...w, findings: [...w.findings, { id: 'F99', text: 'joined later', status: 'open', source: null }] };
  w = applyEvent(w, { type: 'ack', requestId: r.id, outcome: 'received', by: S1 }, at('2026-12-10T13:01:00.000Z')).work;
  const settled = { ...w, findings: w.findings.map(f => ({ ...f, status: f.id === r.findings[0] ? 'resolved' : f.status })) };
  assert.deepEqual(settledRequests({ 'W-1': settled }), [], 'same head: the supervisor settled it itself');
  const x = applyEvent(w, { type: 'ack', requestId: r.id, outcome: 'declined', by: S1, note: 'nothing to do' }, at('2026-12-10T13:05:00.000Z')).work;
  assert.equal(x.findings.find(f => f.id === 'F99').status, 'accepted');
});
