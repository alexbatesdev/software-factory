import { DEFAULT_REPO } from '../core/work.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoDispatchPlan, heldRoundRequests } from '../core/dispatch.mjs';
import { inboxCommands } from '../core/inbox.mjs';
import { derivedCtx, openStore } from '../core/store.mjs';
import { notifiedReviewHeads, queuedForStream } from '../core/notifier.mjs';

const S1 = 'sup: stream-1 (support+sec)', S2 = 'sup: stream-conf-stack';
const cfg = { supervisors: { [S1]: { areas: 'PED', match: ['position end date', 'support'] }, [S2]: { areas: 'ATS', match: ['ats', 'ashby'] } }, exclude: ['W-67'], mutationBranch: 'mutation' };
// The server records a supervisor owner as the stream (ensureStream); fixtures mirror that, pinned unless a test says otherwise.
const w = (id, over = {}) => { const x = { id, title: 'Something', phase: 'ready', priority: 3, owner: S1, openQuestions: 0, openDeps: [], externalDeps: [], requests: [], assignments: [], links: {}, ...over }; const stream = [S1, S2].includes(x.owner) ? x.owner : null; return { stream, streamPin: stream ? { by: 'test' } : null, ...x }; };
const loose = (id, over = {}) => w(id, { streamPin: null, ...over });
const plan = (works, terminals = []) => Object.fromEntries(autoDispatchPlan(works, cfg, { terminals }).map(p => [p.id, p]));

test('a ready, unblocked record with an idle stream dispatches; a queued one without a request gets one', () => {
  const p = plan([w('W-1'), w('W-2', { phase: 'queued', owner: S2 })]);
  assert.deepEqual([p['W-1'].action, p['W-2'].action], ['queue', 'request']);
  assert.match(p['W-1'].reason, /no open questions/);
});

test('a stream with active work makes the next record wait its turn, one dispatch per stream', () => {
  const busy = plan([w('W-1', { phase: 'implementation' }), w('W-2')]);
  assert.match(busy['W-2'].reason, /W-1/);
  assert.equal(busy['W-2'].action, null);
  const two = plan([w('W-3', { priority: 2 }), w('W-4')]);
  assert.deepEqual([two['W-3'].action, two['W-4'].action], ['queue', null]);
  const both = plan([w('W-7', { phase: 'awaiting_human_approval', assignments: [{ kind: 'implementation', status: 'queued' }] }), w('W-8', { phase: 'fixes', assignments: [{ kind: 'fixes', status: 'started' }] }), w('W-9')]);
  assert.match(both['W-9'].reason, /busy with W-8/, 'names the job running, not one queued behind it');
  const reviewing = plan([w('W-5', { phase: 'review' }), w('W-6')]);
  assert.equal(reviewing['W-6'].action, 'queue', 'a review does not hold the worker');
});

test('questions, dependencies, external deps, holds, Mutation, trusted reviews and Terminals never dispatch', () => {
  const p = plan([
    w('W-10', { openQuestions: 1 }), w('W-11', { openDeps: ['W-9'] }), w('W-12', { externalDeps: [{ text: '#8050 merges' }] }),
    w('W-13', { intakeHold: { by: 'Alex' } }), w('W-67'),
    w('W-15', { owner: 'pr-1-trusted-review' }), w('W-16', { owner: 'sup: in-terminals' }),
  ], ['sup: in-terminals']);
  for (const [id, re] of [['W-10', /question/], ['W-11', /W-9/], ['W-12', /8050/], ['W-13', /hold/], ['W-67', /excluded/i], ['W-15', /trusted review/], ['W-16', /Terminals/]])
    assert.deepEqual([p[id].action, re.test(p[id].reason)], [null, true], `${id}: ${p[id].reason}`);
});

test('work no stream is bound to goes to the least-loaded free stream, whatever its topic', () => {
  const p = plan([w('W-1', { phase: 'review' }), w('W-2', { phase: 'queued', requests: [{ type: 'dispatch', ack: { outcome: 'received' } }] }),
    loose('W-20', { owner: null, title: 'Ashby send values' }), loose('W-21', { title: 'Position end date' })]);
  assert.deepEqual([p['W-20'].action, p['W-20'].to, p['W-20'].owner], ['queue', S2, S2]);
  assert.match(p['W-20'].reason, /least loaded/);
  assert.equal(p['W-21'].action, null, 'S2 took W-20 this tick, and S1 holds W-2, acked and about to start (W-554)');
});

test('a never-started record leaves a busy stream for a free one', () => {
  const p = plan([w('W-1', { phase: 'implementation' }), loose('W-2', { phase: 'queued' })]);
  assert.deepEqual([p['W-2'].action, p['W-2'].to, p['W-2'].owner], ['request', S2, S2]);
});

test('pinned records and records sharing a branch with a live job go to their own stream; one only worked there before goes to the free one (W-505)', () => {
  const worked = { assignments: [{ kind: 'implementation', status: 'done' }] }, live = { assignments: [{ kind: 'implementation', status: 'started' }] };
  const p = plan([w('W-1', { phase: 'implementation' }), w('W-2'), loose('W-3', worked),
    loose('W-9', { phase: 'implementation', ...live }), loose('W-4', { owner: null, deps: ['W-9'] }), loose('W-5', { owner: null, related: [{ to: 'W-9', kind: 'same-work' }] })]);
  for (const [id, why] of [['W-2', /pinned/], ['W-4', /W-9 shares/], ['W-5', /W-9 shares/]])
    assert.deepEqual([p[id].action, /busy with W-1/.test(p[id].reason), why.test(p[id].reason)], [null, true, true], `${id}: ${p[id].reason}`);
  assert.deepEqual([p['W-3'].action, p['W-3'].to], ['queue', S2], 'Alex 11-16: one queue; having worked on it once no longer binds it');
});

test('when every stream is busy, unbound work waits', () => {
  const p = plan([w('W-1', { phase: 'implementation' }), w('W-2', { phase: 'fixes', owner: S2 }), loose('W-3')]);
  assert.equal(p['W-3'].action, null);
  assert.match(p['W-3'].reason, /every stream is busy/);
});

test('a queued record already requested or assigned is left to its supervisor', () => {
  const p = plan([w('W-30', { phase: 'queued', requests: [{ type: 'dispatch', ack: null }] }), w('W-31', { phase: 'queued', owner: S2, requests: [{ type: 'dispatch', ack: { outcome: 'received' } }] })]);
  assert.equal(p['W-30'], undefined);
  assert.equal(p['W-31'], undefined);
});

test('priority work waits only for what the stream is running, not for work queued ahead of it', () => {
  const queuedAhead = w('W-1', { phase: 'queued', assignments: [{ kind: 'implementation', status: 'queued' }], requests: [{ type: 'dispatch', ack: { outcome: 'received' } }] });
  assert.equal(plan([queuedAhead, w('W-2', { priority: 1 })])['W-2'].action, 'queue');
  assert.equal(plan([queuedAhead, w('W-3')])['W-3'].action, null, 'ordinary work still waits its turn');
  const running = w('W-1', { phase: 'implementation', assignments: [{ kind: 'implementation', status: 'started' }] });
  assert.match(plan([running, w('W-2', { priority: 1 })])['W-2'].reason, /busy with W-1/, 'it never interrupts running work');
});

// One source for queue order: a second sort on priority in the core would let the two queues disagree.
test('queue order is decided only by queueOrder in core/work.mjs', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('../core/', import.meta.url);
  const copies = readdirSync(dir).filter(f => f.endsWith('.mjs') && f !== 'work.mjs' && /priority \?\? 3/.test(readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(copies, []);
});

test("an internal review the stream's own worker is running holds the stream", () => {
  const c = { ...cfg, supervisors: { [S1]: { worker: 'sbx: stream-1' }, [S2]: { worker: 'sbx: stream-conf-stack' } } };
  const p = Object.fromEntries(autoDispatchPlan([w('W-1', { phase: 'rereview', assignments: [{ id: 'R3', kind: 'review', owner: 'sbx: stream-1', status: 'started' }] }), loose('W-2', { owner: null }), w('W-3')], c).map(x => [x.id, x]));
  assert.equal(p['W-3'].action, null, 'pinned to the busy stream, so it waits');
  assert.match(p['W-3'].reason, /busy with W-1/);
  assert.equal(p['W-2'].to, S2, 'unbound work goes to the free stream');
});

test('a factory record is the board developer\'s, never stream work', () => {
  const p = plan([loose('W-1', { kind: 'factory', owner: 'triage board worker' })]);
  assert.equal(p['W-1'].action, null);
  assert.match(p['W-1'].reason, /factory developer/);
});

test('a record waiting on Alex holds no stream, so queued work can start there', () => {
  const p = plan([w('W-1', { phase: 'fixes', openQuestions: 2 }), w('W-2')]);
  assert.equal(p['W-2'].action, 'queue');
});

test('a worker stuck on a named blocker frees its stream for unblocked work; an unnamed block still holds it', () => {
  const stuck = waitingOn => w('W-1', { phase: 'implementation', assignments: [{ id: 'R1', kind: 'implementation', owner: S1, status: 'blocked', waitingOn }] });
  assert.equal(plan([stuck('TB-9'), w('W-2')])['W-2'].to, S1, 'parked on TB-9: the stream takes the next record');
  assert.equal(plan([stuck(null), w('W-2')])['W-2'].action, null, 'blocked with nothing named: still holds the stream');
});

test('a parked assignment resumes on its own stream once its blocker clears and the stream is free', () => {
  const parked = cleared => w('W-1', { phase: 'implementation', parked: [{ assignmentId: 'R1', waitingOn: 'W-5', cleared }], assignments: [{ id: 'R1', kind: 'implementation', owner: S1, status: 'blocked', waitingOn: 'W-5' }] });
  assert.deepEqual(['action', 'to', 'assignmentId'].map(k => plan([parked(true)])['W-1']?.[k]), ['resume', S1, 'R1']);
  assert.equal(plan([parked(false)])['W-1'], undefined, 'still waiting: nothing planned');
  assert.equal(plan([parked(true), w('W-3', { phase: 'implementation', assignments: [{ id: 'R1', kind: 'implementation', owner: S1, status: 'started' }] })])['W-1'].action, null, 'stream busy: waits its turn');
});

test('a record parked on someone, owned by a non-stream seat, or declined by a stream is not sent there (W-217, W-186 shape)', () => {
  const p = plan([
    loose('W-1', { waitingOn: { who: 'Alex', what: 'role-file edit' } }),
    loose('W-2', { owner: 'triage board worker', kind: 'build' }),
    loose('W-3', { owner: null, phase: 'queued', requests: [{ type: 'dispatch', ack: { by: S1, outcome: 'declined' } }] }),
  ]);
  assert.match(p['W-1'].reason, /waiting on Alex/); assert.equal(p['W-1'].action, null);
  assert.match(p['W-2'].reason, /triage board worker/); assert.equal(p['W-2'].action, null);
  assert.equal(p['W-3'].to, S2, 'goes to the stream that has not declined it');
});

test('a host stream takes only records in its repos; the sbx streams take everything else', () => {
  const H = 'sup: host';
  const hcfg = { ...cfg, supervisors: { ...cfg.supervisors, [H]: { repos: { 'teamwork-mini-mcp': '~/Code/repos/teamwork mini mcp' } } } };
  const p = Object.fromEntries(autoDispatchPlan([
    loose('W-1', { owner: null, repo: 'teamwork-mini-mcp' }), loose('W-2', { owner: null, repo: 'app' }), loose('W-3', { owner: null }),
  ], hcfg).map(x => [x.id, x]));
  assert.equal(p['W-1'].to, H);
  assert.notEqual(p['W-2'].to, H);
  assert.notEqual(p['W-3'].to, H);
  const pinned = autoDispatchPlan([w('W-4', { owner: S1, repo: 'teamwork-mini-mcp' })], hcfg)[0];
  assert.deepEqual([pinned.action, /can't work in teamwork-mini-mcp/.test(pinned.reason)], [null, true], pinned.reason);
});

test('a host stream also takes records on the branches it names, so Mutation work runs on the host', () => {
  const H = 'sup: host';
  const hcfg = { ...cfg, mutationBranch: undefined, supervisors: { ...cfg.supervisors, [H]: { repos: { 'customer-configs': '~/Code/repos/customer-configs' }, branches: 'alex/(mutation-tester|test-quality/mutation-gaps)' } } };
  const p = Object.fromEntries(autoDispatchPlan([
    loose('W-1', { owner: null, repo: 'app', links: { branch: 'alex/test-quality/mutation-gaps-3' } }),
    loose('W-2', { owner: null, repo: 'customer-configs' }),
    loose('W-3', { owner: null, repo: 'app', links: { branch: 'alex/security/graphql-mutation-id-loads' } }),
  ], hcfg).map(x => [x.id, x]));
  assert.equal(p['W-1'].to, H);
  assert.match(p['W-2'].reason, /sup: host with W-1/, 'waits for the host, never an sbx stream');
  assert.notEqual(p['W-3'].to, H);
});

import { scoutPlan, sentryCited, sentryTracked } from '../core/scout.mjs';
const SC = { maxProposals: 3, retryHours: 6, maxUntriaged: 5, projects: ['web', 'app-eu'] };
const scfg = { ...cfg, scout: SC };
const NOW = '2026-11-09T12:00:00.000Z';
const scout = (id, over = {}) => w(id, { kind: 'scout', phase: 'done', completion: { at: '2026-11-09T05:00:00.000Z' }, assignments: [{ id: 'R1', status: 'done' }], ...over });

test('an idle stream with nothing to dispatch gets a Sentry scout that skips issues the board already cites', () => {
  const works = [w('W-1', { phase: 'implementation' }), loose('W-2', { owner: null, phase: 'done', links: { sentry: 'https://acmeapp.sentry.io/issues/6012345678/' }, updates: [{ text: 'Seen as APP-EU-2K4 too' }] })];
  const p = scoutPlan(works, autoDispatchPlan(works, scfg), scfg, NOW);
  assert.equal(p.to, S2, 'the free stream, not the one building W-1');
  assert.deepEqual([p.create.kind, p.create.owner, p.create.phase, p.create.source.scan.pass], ['scout', S2, 'ready', 'enterprise']);
  assert.match(p.create.objective, /6012345678, APP-EU-2K4/);
  assert.match(p.create.objective, /Project web only/);
  assert.match(p.create.objective, /at most 3/);
  assert.match(p.create.objective, /actually broken and actually matters/);
});

test('use leftover capacity after delivery, respecting open scouts and the untriaged proposal limit', () => {
  const none = (works, now = NOW) => scoutPlan(works, autoDispatchPlan(works, scfg), scfg, now).to;
  assert.equal(none([w('W-1')]), S2, 'a ready record takes S1 first');
  assert.equal(none([w('W-1'), w('W-2', { owner: S2 })]), undefined);
  assert.equal(none([scout('W-1', { phase: 'queued' })]), undefined);
  assert.equal(none([scout('W-1')], '2026-11-09T10:59:00.000Z'), S1, 'a legacy unscoped run does not suppress the new targeted search');
  assert.equal(none([scout('W-1')]), S1);
  const proposals = n => Array.from({ length: n }, (_, i) => loose(`W-${i + 2}`, { owner: null, phase: i % 2 ? 'intake' : 'proposed', proposedFrom: 'W-1' }));
  assert.equal(none([scout('W-1'), ...proposals(5)]), undefined);
  assert.equal(none([scout('W-1'), ...proposals(4)]), S1);
});

test('a scout no stream started within 6 h is withdrawn so a fresh one can run; a started one is left alone (W-786: W-664 sat 11 days)', () => {
  const stale = scout('W-1', { phase: 'queued', completion: null, createdAt: '2026-11-09T05:59:00.000Z', assignments: [], requests: [{ id: 'R1', type: 'dispatch', at: '2026-11-09T05:59:15.000Z', ack: null }] });
  const p = scoutPlan([stale], autoDispatchPlan([stale], scfg), scfg, NOW);
  assert.deepEqual([p.expire.target, p.expire.payload.type], ['W-1', 'withdraw']);
  assert.equal(p.create, undefined, 'the fresh scout comes on the next tick');
  const fresh = { ...stale, createdAt: '2026-11-09T06:01:00.000Z' };
  assert.equal(scoutPlan([fresh], autoDispatchPlan([fresh], scfg), scfg, NOW).expire, undefined);
  const started = { ...stale, phase: 'implementation', assignments: [{ id: 'R1', status: 'started' }] };
  assert.equal(scoutPlan([started], autoDispatchPlan([started], scfg), scfg, NOW).expire, undefined);
});

test('a scout dropped or expired before any stream started it starts no gap: the next scout can run at once (W-786: W-664 dropped 23:33Z)', () => {
  const none = works => scoutPlan(works, autoDispatchPlan(works, scfg), scfg, NOW).to;
  const dropped = scout('W-1', { phase: 'cancelled', completion: { at: '2026-11-09T11:59:00.000Z' }, assignments: [] });
  assert.equal(none([dropped]), S1);
  const scoped = { ...dropped, source: { scan: { project: 'web', pass: 'enterprise', start: '2026-10-26T12:00:00.000Z', end: NOW } } };
  assert.equal(scoutPlan([scoped], [], scfg, NOW).create.source.scan.project, 'web', 'never run: reclaim the same search');
  assert.equal(scoutPlan([{ ...scoped, assignments: [{ id: 'R1', status: 'done' }] }], [], scfg, NOW).create.source.scan.project, 'app-eu', 'a scout that ran spaces only its own search');
});

test('a window still incomplete after two reruns is not scouted again: the next scout starts after it (W-1407: six scouts of 12-18T08-09Z)', () => {
  const one = { scout: { ...SC, projects: ['web'], enterprise: { projects: [] } } }, cf = { ...scfg, ...one };
  const window = { project: 'web', pass: 'other', start: '2026-11-09T08:00:00.000Z', end: '2026-11-09T09:00:00.000Z' };
  const run = (id, at) => scout(id, { source: { scan: window }, completion: { at, kind: 'no-change', evidence: 'Coverage: incomplete\nUntiered events a rerun cannot classify' } });
  const history = [run('W-1', '2026-11-09T09:10:00.000Z'), run('W-2', '2026-11-09T15:10:00.000Z')];
  const later = '2026-11-10T03:30:00.000Z';
  assert.deepEqual(scoutPlan(history, [], cf, later).create.source.scan.start, window.start, 'a first rerun still retries the same bounds');
  history.push(run('W-3', '2026-11-09T21:10:00.000Z'));
  const next = scoutPlan(history, [], cf, later).create.source.scan;
  assert.deepEqual([next.start, next.end, next.previous], [window.end, '2026-11-10T03:00:00.000Z', 'W-3']);
});

test('W-908: distinct priority searches precede general errors, and only fully covered windows advance', () => {
  const history = [];
  const next = (now = NOW) => scoutPlan(history, [], scfg, now).create;
  for (const [pass, project, evidence] of [
    ['enterprise', 'web', 'Coverage: incomplete\nHTTP 403'],
    ['enterprise', 'app-eu', 'Coverage: complete\nZero matches, read all pages'],
    ['other', 'web', 'Coverage: incomplete\nPage cap'],
    ['other', 'app-eu', 'No coverage receipt'],
  ]) {
    const run = next(), { scan } = run.source;
    assert.deepEqual([scan.pass, scan.project, scan.end], [pass, project, NOW]);
    assert.match(run.objective, /Zero matches.*exhausted pagination/);
    history.push(scout('W-' + (history.length + 1), { source: run.source, completion: { at: NOW, kind: 'no-change', evidence } }));
  }
  assert.equal(next('2026-11-09T12:59:00.000Z'), undefined, 'no unchanged window is searched again');
  const delta = next('2026-11-09T13:01:00.000Z').source.scan;
  assert.deepEqual([delta.project, delta.pass, delta.start, delta.end], ['app-eu', 'enterprise', NOW, '2026-11-09T13:00:00.000Z']);
  const retry = next('2026-11-09T18:01:00.000Z').source.scan;
  assert.equal(retry.previous, 'W-1');
  assert.deepEqual([retry.start, retry.end], [history[0].source.scan.start, NOW], 'resume the identical filters so a saved cursor remains valid');
  history.push(scout('W-5', { source: { scan: retry }, completion: { at: '2026-11-09T18:10:00.000Z', kind: 'no-change', evidence: 'Coverage: complete\nExhausted remaining pages' } }));
  const resumed = scoutPlan(history.filter(w => w.source.scan.project === 'web' && w.source.scan.pass === 'enterprise'), [], { ...scfg, scout: { ...SC, projects: ['web'] } }, '2026-11-09T18:11:00.000Z');
  assert.equal(resumed.create.source.scan.pass, 'other', 'the remaining untouched scope runs first');
  const coveredHistory = history.filter(w => w.source.scan.project === 'web');
  coveredHistory.push(scout('W-6', { source: { scan: resumed.create.source.scan }, completion: { at: '2026-11-09T18:15:00.000Z', evidence: 'Coverage: complete' } }));
  const afterRetry = scoutPlan(coveredHistory, [], { ...scfg, scout: { ...SC, projects: ['web'] } }, '2026-11-09T18:16:00.000Z').create.source.scan;
  assert.deepEqual([afterRetry.previous, afterRetry.start], ['W-5', NOW]);
});

test('a window reported "Coverage: complete." on one line counts as covered and is never searched again (W-1587: W-1565, W-1586)', () => {
  const single = { ...scfg, scout: { ...SC, projects: ['app-eu'], enterprise: { projects: [] } } };
  const scan = { project: 'app-eu', pass: 'other', start: '2026-11-09T03:00:00.000Z', end: NOW };
  const history = [scout('W-1', { source: { scan }, completion: { at: NOW, kind: 'no-change', evidence: 'Coverage: complete. app-eu, 0 proposals filed, 2 skipped' } })];
  const next = scoutPlan(history, [], single, '2026-11-09T18:30:00.000Z').create.source.scan;
  assert.deepEqual([next.start, next.previous], [NOW, 'W-1'], 'the next window starts where the covered one ended');
  history[0].completion.evidence = 'Coverage: completely unclear';
  assert.equal(scoutPlan(history, [], single, '2026-11-09T18:30:00.000Z').create.source.scan.start, scan.start, 'anything else is still a retry');
});

test('W-908: an older ready scout yields to queued delivery even at equal priority; a draining stream cannot scout', () => {
  const works = [w('W-1', { kind: 'scout', priority: 4 }), w('W-2', { priority: 4, phase: 'queued' })];
  const planned = plan(works);
  assert.equal(planned['W-2'].action, 'request');
  assert.equal(planned['W-1'].action, null);
  assert.equal(scoutPlan([], [{ id: 'W-2', action: 'request', to: S1 }], { ...scfg, drain: new Map([[S2, 'offline']]) }, NOW).create, undefined);
});

test('W-908: a second idle sandbox can search a distinct project, while an unscoped scout reserves both', () => {
  const first = scoutPlan([], [], scfg, NOW).create;
  const running = w('W-1', { ...first, phase: 'implementation', assignments: [{ id: 'R1', status: 'started' }] });
  const second = scoutPlan([running], [], scfg, NOW);
  assert.deepEqual([second.to, second.create.source.scan.project, second.create.source.scan.pass], [S2, 'app-eu', 'enterprise']);
  const queued = loose('W-2', second.create);
  assert.equal(plan([running, queued])['W-2'].to, S2, 'the ordinary dispatcher also reserves the running scout worker');
  assert.equal(scoutPlan([running, queued], [], scfg, NOW).create, undefined);
  assert.equal(scoutPlan([{ ...running, source: { type: 'manual' } }], [], scfg, NOW).create, undefined);
});

test('scout inventories and classification samples do not block filing an untracked issue; a real record still does', () => {
  const works = [
    { id: 'W-1', kind: 'factory', updates: [{ text: 'Verified classification on WEB-A' }] },
    { id: 'W-2', kind: 'scout', updates: [{ text: 'WEB-A last seen yesterday' }] },
    { id: 'W-3', kind: 'build', objective: 'WEB-B fails at checkout' },
  ];
  assert.deepEqual(sentryCited(works, SC.projects), ['WEB-B']);
  assert.deepEqual(sentryTracked(works, SC.projects, 'WEB-A and WEB-B'), { 'WEB-B': ['W-3'] });
});

test("the scout re-checks held scout proposals whose review is due, posting Sentry counts on each (W-787: 16 held proposals, no Sentry at the factory lead's seat)", () => {
  const held = (id, by, over = {}) => loose(id, { owner: null, phase: 'intake', proposedFrom: 'W-1', triage: { bucket: 'intake' }, externalDeps: [{ review: { by, reviewer: 'factory lead' } }], ...over });
  const works = [scout('W-1'), held('W-2', '2026-11-09', { links: { sentry: 'https://acmeapp.sentry.io/issues/6012345678/' } }), held('W-3', '2026-11-20'), held('W-4', '2026-11-01', { phase: 'cancelled' })];
  const brief = scoutPlan(works, autoDispatchPlan(works, scfg), scfg, NOW).create.objective;
  assert.match(brief, /6\. Re-check these held scout proposals .*W-2 \(6012345678\)/);
  assert.doesNotMatch(brief, /W-3 \(|W-4 \(/, 'not before its date, and not once closed');
  assert.doesNotMatch(scoutPlan([scout('W-1')], autoDispatchPlan([scout('W-1')], scfg), scfg, NOW).create.objective, /Re-check/);
});

test('a host stream never scouts: scout work is app', () => {
  const H = 'sup: host';
  const hcfg = { ...scfg, supervisors: { [H]: { repos: { x: '~/x' } }, [S1]: {} } };
  const works = [w('W-1', { phase: 'implementation' })];
  assert.equal(scoutPlan(works, autoDispatchPlan(works, hcfg), hcfg, NOW).to, undefined);
});

test('a running scout never holds its stream: real work dispatches to it', () => {
  const one = { ...scfg, supervisors: { [S1]: {} } };
  const running = scout('W-1', { phase: 'queued', completion: null, requests: [{ type: 'dispatch', ack: { outcome: 'received' } }], assignments: [{ id: 'R1', kind: 'discovery', status: 'started' }] });
  const p = Object.fromEntries(autoDispatchPlan([running, w('W-2')], one).map(x => [x.id, x]));
  assert.equal(p['W-2'].action, 'queue');
  assert.equal(p['W-1'], undefined, 'the scout itself is left to finish');
});

test('Sentry citations: issue URLs in either form and short ids for the scanned projects', () => {
  assert.deepEqual(sentryCited([{ title: 'WEB-1A2 crash', objective: 'https://sentry.io/organizations/acmeapp/issues/42/ and WEB-IN things', links: {}, updates: [] }], SC.projects), ['42', 'WEB-1A2', 'WEB-IN'],
    'an all-letter word like WEB-IN is skipped too: a needless skip costs nothing, a missed id re-files a tracked error (W-348)');
  assert.deepEqual(sentryCited([{ title: 'x', objective: 'https://acme-org.sentry.io/issues/WEB-ETM and WEB-GVZ', links: {}, updates: [] }], SC.projects), ['WEB-ETM', 'WEB-GVZ'], 'W-323 and W-343 cite all-letter short ids (W-348)');
});

test('a new PR nobody asked for waits for Alex: agent-filed build work with no PR holds until approved; Teamwork tasks and existing PRs go (Alex, 11-09)', () => {
  const p = plan([w('W-1', { kind: 'build', source: { type: 'manual' }, proposedFrom: 'W-9' }), w('W-2', { kind: 'build', source: { type: 'teamwork' }, owner: S2 }),
    w('W-3', { kind: 'pr-feedback', source: { type: 'agent', by: 'board lead' }, links: { pr: 'https://github.com/o/r/pull/1' }, streamPin: null, owner: null })]);
  assert.equal(p['W-1'].action, null); assert.match(p['W-1'].reason, /Alex's go to open a new PR/);
  assert.deepEqual([p['W-2'].action, p['W-3'].action], ['queue', 'queue']);
  assert.equal(plan([w('W-1', { kind: 'build', source: { type: 'manual' }, prApproval: { by: 'Alex (dashboard)' } })])['W-1'].action, 'queue');
  const trusted = autoDispatchPlan([w('W-4', { kind: 'build', source: { type: 'agent', by: 'local-head' } })], { ...cfg, prApproval: { trusted: ['teamwork', 'agent:local-head'] } });
  assert.equal(trusted[0].action, 'queue', 'a source in config.prApproval.trusted needs no click');
});

test("only a company repo's work needs Alex's go for a new PR; Alex's own tooling commits to main (Alex, 11-09, W-186)", () => {
  const pc = { ...cfg, prApproval: { trusted: ['teamwork'], repos: [DEFAULT_REPO, 'customer-configs'] } };
  const at = (repo) => autoDispatchPlan([loose('W-1', { kind: 'build', source: { type: 'agent', by: 'local-head' }, repo })], pc)[0];
  assert.equal(at('teamwork-mini-mcp').action, 'queue');
  assert.match(at('customer-configs').reason, /Alex's go/);
  assert.match(at(undefined).reason, /Alex's go/, 'no repo means the default repo');
});

test('support work queues ahead of every non-support job, Alex-prioritised ones included (Alex, 11-30, W-680)', () => {
  const order = autoDispatchPlan([loose('W-1'), loose('W-2', { support: true }), loose('W-3', { priority: 1 })], { ...cfg, supervisors: { [S1]: {} } }).filter(p => p.action).map(p => p.id);
  assert.deepEqual(order, ['W-2']);
  const supports = autoDispatchPlan([loose('W-4', { support: true }), loose('W-5', { support: true }), loose('W-6', { support: true, priority: 1 })], { ...cfg, supervisors: { [S1]: {} } }).filter(p => p.action).map(p => p.id);
  assert.deepEqual(supports, ['W-6'], 'within support: the one Alex prioritised first');
  const oldest = autoDispatchPlan([loose('W-8', { support: true }), loose('W-7', { support: true })], { ...cfg, supervisors: { [S1]: {} } }).filter(p => p.action).map(p => p.id);
  assert.deepEqual(oldest, ['W-7'], 'then the oldest');
  const two = autoDispatchPlan([loose('W-1'), loose('W-2', { support: true })], { ...cfg, supervisors: { [S1]: {} } }).filter(p => p.action).map(p => p.id);
  assert.deepEqual(two, ['W-2']);
});

test('queued support work takes a free stream before a parked job resumes there (Alex, 11-09, W-313)', () => {
  const parked = w('W-1', { phase: 'implementation', parked: [{ assignmentId: 'R1', waitingOn: 'TB-9', cleared: true }], assignments: [{ id: 'R1', kind: 'implementation', owner: S1, status: 'blocked', waitingOn: 'TB-9' }] });
  const p = plan([parked, w('W-2', { support: true })]);
  assert.equal(p['W-2'].action, 'queue');
  assert.equal(p['W-1'].action, null); assert.match(p['W-1'].reason, /busy with W-2/);
});

test("a support job's cleared park resumes on a free stream when its own is busy, ahead of other work (W-313: W-671 waited on stream-1)", () => {
  const sup = w('W-1', { support: true, streamPin: null, phase: 'implementation', parked: [{ assignmentId: 'R4', waitingOn: 'TB-9', cleared: true }], assignments: [{ id: 'R4', kind: 'fixes', owner: S1, status: 'blocked', waitingOn: 'TB-9' }] });
  const busyOnS1 = w('W-3', { phase: 'implementation', assignments: [{ id: 'R1', kind: 'implementation', owner: S1, status: 'started' }] });
  const p = plan([sup, busyOnS1, loose('W-2')]);
  assert.deepEqual([p['W-1'].action, p['W-1'].to, p['W-1'].from], ['resume', S2, S1]);
  assert.match(p['W-2'].reason, /every stream is busy/);
  assert.equal(plan([{ ...sup, support: false }, busyOnS1])['W-1'].action, null, 'other parked work still waits for its own stream');
  assert.equal(plan([{ ...sup, streamPin: { by: 'alex' } }, busyOnS1])['W-1'].action, null, 'a pinned job waits for its pin');
});

import { scoutBrief } from '../core/scout.mjs';
test("the scout reproduces on an origin/main worktree, never the clone's base checkout, which may sit on production (W-327)", () => {
  const b = scoutBrief({ projects: ['p'], maxProposals: 2 }, []);
  assert.match(b, /fresh worktree off origin\/main/);
  assert.match(b, /never the clone's base checkout/);
});

test('the scout reads Sentry with bin/obs and its read-only token, never the Sentry MCP, rechecks included (W-994: W-993 searched nothing)', () => {
  const b = scoutBrief({ projects: ['p'], maxProposals: 2 }, [], ['W-5 (BUILT-1)']);
  assert.match(b, /`bin\/obs issues/);
  assert.match(b, /\$SENTRY_AUTH_TOKEN/);
  assert.match(b, /Never the Sentry MCP/);
  assert.match(b, /Re-check[^\n]*bin\/obs/);
});

test('support work skips the new-PR go when dispatching (W-329)', () => {
  const run = support => autoDispatchPlan([w('W-1', { kind: 'build', source: { type: 'manual' }, support })], { ...cfg, prApproval: { trusted: ['teamwork'] } }, { terminals: [] })[0];
  assert.match(run(false).reason, /Alex's go/, 'unasked extra work waits');
  assert.ok(run(true).action, 'support work dispatches');
});

test("a record pinned to a host stream on someone's word is sent there even outside the host's repos; unpinned, a sandbox stream takes it (W-356: W-354 ACME)", () => {
  const H = 'sup: host', hcfg = { ...cfg, supervisors: { ...cfg.supervisors, [H]: { repos: { 'teamwork-mini-mcp': {} } } } };
  const rec = over => w('W-354', { owner: H, stream: H, support: true, kind: 'build', source: { type: 'teamwork' }, ...over });
  const run = over => autoDispatchPlan([rec(over)], hcfg, { terminals: [] })[0];
  assert.notEqual(run({}).to, H, 'owner alone does not bind: unpinned app work goes to a sandbox stream');
  assert.deepEqual([run({ streamPin: { by: "local-head, on Alex's word" } }).action, run({ streamPin: { by: 'x' } }).to], ['queue', H]);
});

test('an assignment recorded as queued, with no dispatch request, gets one when its stream is free (W-482: W-481 R1)', () => {
  const queued = w('W-481', { phase: 'queued', owner: S2, assignments: [{ id: 'R1', kind: 'implementation', status: 'queued', owner: S2 }] });
  assert.equal(plan([queued])['W-481']?.action, 'request', 'it does not wait on itself');
  const behind = plan([queued, w('W-376', { phase: 'implementation', owner: S2, assignments: [{ id: 'R1', kind: 'implementation', status: 'started' }] })]);
  assert.match(behind['W-481'].reason, /busy with W-376/, 'a busy stream still makes it wait its turn');
});

// W-505 (Alex 11-16: "1 queue balanced among streams"): 19:00Z, stream-1 ran W-235 with three fixes rounds waiting behind it
// while stream-2 sat free. A fixes or review request no worker has started joins one factory queue.
const fixesWaiting = (id, over = {}) => loose(id, { phase: 'fixes', stream: S1, owner: S1, head: 'h1', links: { pr: `https://github.com/acme-org/app/pull/${id.slice(2)}` },
  assignments: [{ id: 'R1', kind: 'implementation', status: 'done' }], requests: [{ id: 'R5', type: 'fixes', ack: null, head: 'h1', delivery: 'pending' }], ...over });

test('a fixes round waiting on a busy stream goes to the next free stream; the rest wait their turn in one queue (W-505)', () => {
  const running = loose('W-235', { phase: 'implementation', stream: S1, owner: S1, assignments: [{ id: 'R9', kind: 'implementation', status: 'started' }] });
  const p = plan([running, fixesWaiting('W-71'), fixesWaiting('W-76'), fixesWaiting('W-478')]);
  assert.deepEqual([p['W-71'].action, p['W-71'].to], ['route', S2], 'the built stream is busy, so the free one takes it');
  assert.equal(p['W-71'].request, 'W-71/R5');
  assert.equal(p['W-76'].action, null); assert.match(p['W-76'].reason, /every stream is busy/);
  assert.equal(p['W-478'].action, null);
});

test('a fixes round whose own stream is free stays there, and one Alex pinned waits for its stream (W-505)', () => {
  assert.deepEqual([plan([fixesWaiting('W-71')])['W-71'].action, plan([fixesWaiting('W-71')])['W-71'].to], ['deliver', S1]);
  const running = loose('W-235', { phase: 'implementation', stream: S1, owner: S1, assignments: [{ id: 'R9', kind: 'implementation', status: 'started' }] });
  const pinned = plan([running, fixesWaiting('W-71', { streamPin: { by: 'Alex' } })]);
  assert.equal(pinned['W-71'].action, null); assert.match(pinned['W-71'].reason, /busy with W-235.*pinned/);
});

// W-1300 (Alex 12-17: "does the factory actively check for and fix PRs with merge conflicts?"): W-1002's #9482 conflicted with its
// base branch and W-1003's #9485 with main minutes after #9440 merged, and each round queued behind larger work.
const conflicted = (id, base, over = {}) => fixesWaiting(id, { links: { pr: `https://github.com/acme-org/app/pull/${id.slice(2)}`, branch: `b/${id}` },
  findings: [{ id: 'F1', status: 'open', source: { type: 'conflict', head: 'h1', at: '2026-12-17T22:32:00Z', ...(base && { base }) } }],
  requests: [{ id: 'R5', type: 'fixes', by: 'github', ack: null, head: 'h1', delivery: 'pending', findings: ['F1'] }], ...over });

test('a stacked PR\'s conflict round waits while its base PR has its own conflict open, then goes (W-1300)', () => {
  const parent = conflicted('W-1001', null, { links: { pr: 'https://github.com/acme-org/app/pull/9440', branch: 'alex/global-search/41718055-ranking' } });
  const child = conflicted('W-1002', 'alex/global-search/41718055-ranking');
  const p = plan([parent, child]);
  assert.equal(p['W-1002'].action, null);
  assert.match(p['W-1002'].reason, /its base alex\/global-search\/41718055-ranking \(W-1001\) conflicts too/);
  assert.ok(p['W-1001'].action, 'the parent goes');
  const merged = { ...parent, findings: [{ ...parent.findings[0], status: 'resolved' }], requests: [] };
  assert.ok(plan([merged, child])['W-1002'].action, 'the parent merged main in, so the child goes');
  assert.ok(plan([{ ...parent, waitingOn: { who: 'project code-complete', what: 'hold' } }, child])['W-1002'].action, 'a parent held on a recorded wait does not hold the child');
  const otherRepo = { ...parent, links: { ...parent.links, pr: 'https://github.com/acme-org/other/pull/1' } };
  assert.ok(plan([otherRepo, child])['W-1002'].action, 'a branch of the same name in another repo is not its base');
});

test('a fixes round already told to its stream stays with it, so no supervisor holds a stale notice (W-505)', () => {
  const running = loose('W-235', { phase: 'implementation', stream: S1, owner: S1, assignments: [{ id: 'R9', kind: 'implementation', status: 'started' }] });
  const p = Object.fromEntries(autoDispatchPlan([running, fixesWaiting('W-71')], { ...cfg, toldRequests: new Set(['W-71/R5']) }).map(x => [x.id, x]));
  assert.notEqual(p['W-71']?.action, 'route');
});

test('a fixes round GitHub asked for reaches a stream while the record has open questions; new work still waits on them (W-544)', () => {
  const parkedOn = { assignments: [{ id: 'R1', kind: 'implementation', status: 'done' }, { id: 'R4', kind: 'fixes', status: 'blocked', waitingOn: 'TB-253' }], openQuestions: 2 };
  const p = plan([fixesWaiting('W-77', { ...parkedOn, requests: [{ id: 'R5', type: 'fixes', by: 'github', ack: null, head: 'h1', delivery: 'pending' }] })]);
  assert.deepEqual([p['W-77'].action, p['W-77'].request], ['deliver', 'W-77/R5']);
  assert.equal(plan([loose('W-1', { openQuestions: 1 })])['W-1'].action, null);
});

test('a review round reaches a stream while the record has an open question; its fixes round still waits on it (W-734: W-708 R7 on TB-303)', () => {
  const onQuestion = { phase: 'rereview', assignments: [{ id: 'R7', kind: 'fixes', status: 'done' }], openQuestions: 1, waitingOn: { who: 'TB-303', what: 'three calls' } };
  const review = plan([fixesWaiting('W-708', { ...onQuestion, requests: [{ id: 'R7', type: 'review', by: S1, ack: null, head: 'h1' }] })])['W-708'];
  assert.deepEqual([review.action, review.request], ['deliver', 'W-708/R7']);
  const fixes = plan([fixesWaiting('W-708', { ...onQuestion, phase: 'fixes', requests: [{ id: 'R7', type: 'fixes', by: S1, ack: null, head: 'h1' }] })])['W-708'];
  assert.equal(fixes.action, null);
});

test("a project's task that isn't ready to start waits, naming what it needs (projects phase B)", () => {
  const p = plan([loose('W-1', { projectGate: { slug: '2026-10-position-end-date', ready: false, reasons: ['no test plan for task 102'] } }), loose('W-2', { projectGate: { slug: 'x', ready: true, reasons: [] } })]);
  assert.equal(p['W-1'].action, null); assert.match(p['W-1'].reason, /project 2026-10-position-end-date isn't ready for it: no test plan for task 102/);
  assert.equal(p['W-2'].action, 'queue');
});

test('a fixes round with a queued job nobody has started, and a request no stream was told of, is in the factory queue (W-533)', () => {
  const p = plan([fixesWaiting('W-76', { assignments: [{ id: 'R1', kind: 'implementation', status: 'done' }, { id: 'R12', kind: 'fixes', status: 'queued' }] })]);
  assert.deepEqual([p['W-76'].action, p['W-76'].request], ['deliver', 'W-76/R5']);
});

test('a dispatch its supervisor acked but has not started yet still holds the stream (W-554)', () => {
  const acked = loose('W-341', { phase: 'queued', owner: S2, stream: S2, requests: [{ id: 'R1', type: 'dispatch', ack: { outcome: 'received', by: S2 } }] });
  const p = plan([acked, loose('W-553', { owner: null }), loose('W-1', { owner: S1, stream: S1, phase: 'implementation' })]);
  assert.equal(p['W-553'].action, null, 'every stream is taken');
  assert.match(p['W-553'].reason, /W-341/);
});

// W-1424 (Alex 12-29): it doesn't matter which agent runs an internal review; config.reviewAgent only breaks a tie.
test("a review round runs on whichever agent's stream is free; config.reviewAgent only breaks a tie (W-1424)", () => {
  const codex = { ...cfg, supervisors: { [S1]: cfg.supervisors[S1], [S2]: { ...cfg.supervisors[S2], agent: 'codex' } } };
  const reviewWaiting = (id, over = {}) => fixesWaiting(id, { phase: 'review', stream: S2, owner: S2, requests: [{ id: 'R6', type: 'review', ack: null, head: 'h1', delivery: 'pending' }], ...over });
  const p = id => Object.fromEntries(autoDispatchPlan(id, codex).map(x => [x.id, x]));
  assert.equal(p([reviewWaiting('W-71')])['W-71'].to, S1, 'both free and equally loaded: the review agent (Claude by default) wins the tie');
  assert.equal(autoDispatchPlan([reviewWaiting('W-72')], { ...codex, reviewAgent: 'codex' })[0].to, S2, 'reviewAgent codex: the Codex stream wins it');
  const claudeBusy = loose('W-235', { phase: 'implementation', stream: S1, owner: S1, assignments: [{ id: 'R9', kind: 'implementation', status: 'started' }] });
  assert.equal(p([claudeBusy, reviewWaiting('W-73', { stream: null, owner: null })])['W-73'].to, S2, 'the Claude stream is busy: the free Codex stream takes it');
  const codexBusy = loose('W-236', { phase: 'implementation', stream: S2, owner: S2, assignments: [{ id: 'R9', kind: 'implementation', status: 'started' }] });
  assert.equal(p([codexBusy, reviewWaiting('W-74')])['W-74'].to, S1, 'its Codex stream is busy: the free Claude stream takes it');
});

// W-557 (Alex 11-18): a job goes to the agent that fits it; after a wait any free stream takes it, so nothing starves.
test('a job prefers the agent that fits its type, and takes any free stream once it has waited long enough (W-557)', () => {
  const S3 = 'sup: stream-3';
  const mixed = { ...cfg, supervisors: { [S1]: cfg.supervisors[S1], [S2]: { ...cfg.supervisors[S2], agent: 'codex' }, [S3]: {} }, agentFallbackMs: 20 * 60000 };
  const at = (works, now = '2026-11-18T19:00:00.000Z') => Object.fromEntries(autoDispatchPlan(works, { ...mixed, now }).map(x => [x.id, x]));
  const req = at => [{ id: 'R5', type: 'fixes', ack: null, head: 'h1', delivery: 'pending', at }];
  // A fixes round with a Codex stream free goes there, though a Claude stream is free too.
  assert.equal(at([fixesWaiting('W-71', { stream: null, owner: null, requests: req('2026-11-18T18:59:00.000Z') })])['W-71'].to, S2);
  // A planning job goes to Claude even when Codex is the least loaded.
  assert.notEqual(at([loose('W-512', { owner: null, repo: 'project-planning', createdAt: '2026-11-18T18:59:00.000Z' })])['W-512'].to, S2);
  // Codex busy: a fresh fixes round waits for it, an old one takes the free Claude stream.
  const codexBusy = loose('W-9', { phase: 'implementation', stream: S2, owner: S2, assignments: [{ id: 'R1', kind: 'implementation', status: 'started' }] });
  const fresh = at([codexBusy, fixesWaiting('W-72', { stream: null, owner: null, requests: req('2026-11-18T18:55:00.000Z') })])['W-72'];
  assert.equal(fresh.action, null); assert.match(fresh.reason, /Codex stream.*20 min/);
  assert.ok([S1, S3].includes(at([codexBusy, fixesWaiting('W-73', { stream: null, owner: null, requests: req('2026-11-18T18:30:00.000Z') })])['W-73'].to), 'waited 30 min: any free stream');
  // A model on the record wins: it needs Claude, whatever the job.
  assert.notEqual(at([fixesWaiting('W-74', { stream: null, owner: null, model: 'opus', requests: req('2026-11-18T18:59:00.000Z') })])['W-74'].to, S2);
  // A Sentry fix the scout proposed prefers Codex; a plain new build has no preference.
  const scout = loose('W-60', { kind: 'scout', phase: 'done', owner: null });
  assert.equal(at([scout, loose('W-61', { owner: null, proposedFrom: 'W-60', createdAt: '2026-11-18T18:59:00.000Z' })])['W-61'].to, S2);
});

test("a GitHub fixes round reaches its stream while the record is parked on a question too; other waits still hold it (W-566)", () => {
  const gh = (id, waitingOn, by = 'github') => fixesWaiting(id, { waitingOn, requests: [{ id: 'R5', type: 'fixes', by, ack: null, head: 'h1', delivery: 'pending' }] });
  assert.equal(plan([gh('W-77', { who: 'TB-256', what: 'product call' })])['W-77'].action, 'deliver');
  assert.equal(plan([gh('W-78', { who: 'TB-256', what: 'product call' }, 'sup: s1')])['W-78'].action, null, 'a round nobody outside asked for still waits');
  assert.equal(plan([gh('W-79', { who: 'Casey', what: 'QA sign-off' })])['W-79'].action, null, 'a hold on a person still holds');
});

test('a scout proposal the factory lead already triaged into intake no longer pauses the scout (W-577)', () => {
  const none = works => scoutPlan(works, autoDispatchPlan(works, scfg), scfg, NOW).to;
  const triaged = n => Array.from({ length: n }, (_, i) => loose(`W-${i + 2}`, { owner: null, phase: 'intake', proposedFrom: 'W-1', triage: { bucket: 'intake', by: 'factory lead', note: 'not reproduced' } }));
  assert.equal(none([scout('W-1'), ...triaged(6)]), S1, 'six triaged into intake: the scout runs');
  const untouched = loose('W-9', { owner: null, phase: 'proposed', proposedFrom: 'W-1' });
  assert.equal(none([scout('W-1'), ...triaged(4), untouched]), S1, 'one untriaged is under the limit');
});

// W-582: a round a supervisor queued for its own worker, with no worker live on the record, while that stream runs another
// record's job: after the fallback wait it's offered to a free stream that can take it.
test("a supervisor's own queued round waiting behind another job on its stream is offered to a free stream after a while (W-582)", () => {
  const S3 = 'sup: stream-3';
  const mixed = { ...cfg, supervisors: { [S1]: { worker: 'sbx: s1' }, [S2]: { worker: 'sbx: s2', agent: 'codex' }, [S3]: { worker: 'sbx: s3' } }, agentFallbackMs: 20 * 60000 };
  const at = (works, now) => Object.fromEntries(autoDispatchPlan(works, { ...mixed, now }).map(x => [x.id, x]));
  const other = loose('W-77', { phase: 'fixes', stream: S2, owner: S2, assignments: [{ id: 'R24', kind: 'fixes', status: 'started', owner: 'sbx: s2' }] });
  const mine = (over = {}) => loose('W-494', { phase: 'implementation', stream: S2, owner: S2, assignments: [
    { id: 'R1', kind: 'implementation', status: 'blocked', owner: 'sbx: s2', waitingOn: 'R2 verification' },
    { id: 'R2', kind: 'review', status: 'queued', owner: 'sbx: s2', version: 1, at: '2026-11-19T18:36:00.000Z', evidence: 'brief ~/plans/x.md' }], ...over });
  const p = at([other, mine()], '2026-11-19T21:00:00.000Z')['W-494'];
  assert.deepEqual([p.action, p.from, p.assignmentId, p.version], ['offer', S2, 'R2', 1]);
  assert.notEqual(p.to, S2);
  assert.match(p.reason, /busy with W-77/);
  assert.equal(at([other, mine()], '2026-11-19T18:40:00.000Z')['W-494']?.action ?? null, null, 'not before the fallback wait');
  assert.equal(at([mine()], '2026-11-19T21:00:00.000Z')['W-494']?.action ?? null, null, 'its own stream is free: it stays');
  assert.equal(at([other, mine({ streamPin: { by: 'Alex' } })], '2026-11-19T21:00:00.000Z')['W-494']?.action ?? null, null, 'a stream Alex pinned keeps it');
});

// W-591: W-583's review (#8968 against production) waited an hour while priority-1 work took stream-1 first.
test('a production hotfix and its rounds go first in the queue, ahead of priority-1 work (W-591)', () => {
  const one = { ...cfg, supervisors: { [S1]: {} } };
  const first = works => autoDispatchPlan(works, one).filter(p => p.action).map(p => p.id);
  assert.deepEqual(first([loose('W-588', { priority: 1 }), loose('W-590', { links: { branch: 'hotfix/hide-login' } })]), ['W-590'], 'a new hotfix, before its PR exists: its branch says so');
  const review = fixesWaiting('W-583', { phase: 'review', stream: S1, owner: S1, hotfix: true, requests: [{ id: 'R2', type: 'review', ack: null, head: 'h1', delivery: 'pending' }] });
  assert.deepEqual(first([loose('W-588', { priority: 1 }), review]), ['W-583'], "a hotfix's review round");
  const running = loose('W-1', { phase: 'implementation', stream: S1, owner: S1, assignments: [{ id: 'R9', kind: 'implementation', status: 'started' }] });
  const waits = autoDispatchPlan([running, loose('W-590', { hotfix: true })], one).find(p => p.id === 'W-590');
  assert.equal(waits.action, null, 'it never interrupts running work');
  assert.match(waits.reason, /with W-1/);
});

test("a host worker's label as owner doesn't hold its record's next round from the stream that briefed it (W-602)", () => {
  const hostRun = owner => w('W-599', { phase: 'review', owner, stream: S1, streamPin: null, requests: [{ id: 'R2', type: 'review', at: 't', by: S1, ack: null }],
    assignments: [{ id: 'R1', kind: 'implementation', owner: 'w599-ped-spec-tb267', status: 'done', by: S1 }] });
  const p = plan([hostRun('w599-ped-spec-tb267')]);
  assert.notEqual(p['W-599'].action, null, p['W-599'].reason);
  assert.match(plan([hostRun('someone-else')])['W-599'].reason, /not a stream/);
});

test("a host worker the stream handed a lead-queued job doesn't hold the next round as \"not a stream\" (W-911: W-106 R2)", () => {
  const run = ownedBy => w('W-106', { phase: 'review', owner: 'w106-r1-conflict', stream: S1, streamPin: { by: 'local-head' }, requests: [{ id: 'R2', type: 'review', at: 't', by: S1, ack: null }],
    assignments: [{ id: 'R1', kind: 'fixes', owner: 'w106-r1-conflict', ownedBy, status: 'done', by: 'factory lead' }] });
  assert.notEqual(plan([run(S1)])['W-106'].action, null, plan([run(S1)])['W-106'].reason);
  assert.match(plan([run('someone-else')])['W-106'].reason, /not a stream/);
});

test("a round routed off its free stream names why, never \"busy with undefined\" (W-613: W-588 R3)", () => {
  const c = { ...cfg, supervisors: { [S1]: { repos: { 'other-repo': '/x' } }, [S2]: {} } };
  const review = loose('W-1', { phase: 'review', stream: S1, requests: [{ id: 'R3', type: 'review', at: 't', by: 'x', ack: null }] });
  const p = Object.fromEntries(autoDispatchPlan([review], c).map(x => [x.id, x]));
  assert.equal(p['W-1'].to, S2);
  assert.doesNotMatch(p['W-1'].reason, /undefined|busy/, p['W-1'].reason);
  assert.ok(p['W-1'].reason.includes(`${S1} can't take it`), p['W-1'].reason);
});

test('one PR gets one internal review at a time, after any job running on that PR (W-628: four reviews of #8245 queued while W-77 R26 fixes ran)', () => {
  const pr = 'https://github.com/acme-org/app/pull/8245', other = 'https://github.com/acme-org/app/pull/9000';
  const reviewOf = (id, link = pr) => loose(id, { phase: 'rereview', stream: S1, links: { pr: link }, requests: [{ id: 'R3', type: 'review', at: 't', by: 'github', ack: null }] });
  const fixing = loose('W-77', { phase: 'fixes', stream: S2, links: { pr }, assignments: [{ id: 'R26', kind: 'fixes', status: 'started', owner: 'sbx: stream-2' }] });
  const c = { ...cfg, supervisors: { [S1]: {}, [S2]: {}, 'sup: host': {} } };
  const p = Object.fromEntries(autoDispatchPlan([fixing, reviewOf('W-45'), reviewOf('W-46'), reviewOf('W-9', other)], c).map(x => [x.id, x]));
  for (const id of ['W-45', 'W-46']) {
    assert.equal(p[id].action, null, `${id} must not start while W-77 moves the head`);
    assert.ok(p[id].reason.includes("W-77's fixes round (R26) is running on this PR"), p[id].reason);
  }
  assert.ok(p['W-9'].action, 'a review of another PR is not held');
  const q = Object.fromEntries(autoDispatchPlan([reviewOf('W-45'), reviewOf('W-46')], c).map(x => [x.id, x]));
  assert.ok(q['W-45'].action, 'the first review of the PR goes');
  assert.equal(q['W-46'].action, null);
  assert.ok(q['W-46'].reason.includes("W-45's review covers this PR"), q['W-46'].reason);
});

test('a stream whose sbx worker is not running is not offered work, priority work included (W-698)', async () => {
  const { workersDown } = await import('../core/dispatch.mjs');
  const sups = { 'sup: a': { worker: 'sbx: a' }, 'sup: b': { worker: 'sbx: b' }, 'sup: host': { repos: { x: '~/x' } } };
  const units = [{ supervisor: { label: 'sup: a' }, worker: { label: 'sbx: a', sandbox: null } }, { supervisor: { label: 'sup: b' }, worker: { label: 'sbx: b', sandbox: 'box-b' } }];
  const down = workersDown(units, sups);
  assert.deepEqual([...down.keys()], ['sup: a'], 'a pane with no sandbox process is down; a host stream has no sbx worker to check');
  assert.match(workersDown([], sups).get('sup: b'), /no pane/);
  const loggedOut = [{ supervisor: { label: 'sup: a' }, worker: { label: 'sbx: a', sandbox: 'box-a', loginNeeded: '⚠ Not logged in · run /login' } }, { supervisor: { label: 'sup: host', loginNeeded: 'Please run /login' } }, units[1]];
  const out = workersDown(loggedOut, sups);
  assert.deepEqual([...out.keys()], ['sup: a', 'sup: host'], 'a logged-out worker or supervisor takes no new work: it would sit blocked until Alex logs it in (W-1376: W-1031 R3)');
  assert.match(out.get('sup: a'), /sbx: a needs a login/);
  // W-1283: the sandbox name is filled back in for recovery, which must not make the worker look up.
  const { keepSandboxes } = await import('../core/recycle.mjs');
  const fallen = [{ supervisor: { label: 'sup: a' }, worker: { label: 'sbx: a', sandbox: null } }, units[1]];
  keepSandboxes(fallen, { 'sbx: a': 'box-a' });
  assert.equal(fallen[0].worker.sandbox, 'box-a');
  assert.deepEqual([...workersDown(fallen, sups).keys()], ['sup: a']);
  // sup: b carries more load, so without the down check the priority record goes to sup: a.
  const busyOnB = { id: 'W-2', phase: 'queued', stream: 'sup: b', kind: 'task', requests: [], assignments: [], links: {}, openDeps: [], externalDeps: [] };
  const urgent = { id: 'W-1', title: 'Out ASAP', phase: 'ready', priority: 1, openQuestions: 0, openDeps: [], externalDeps: [], requests: [], assignments: [], links: {} };
  const cfgOf = drain => ({ supervisors: sups, drain });
  assert.equal(autoDispatchPlan([urgent, busyOnB], cfgOf(new Map())).find(p => p.id === 'W-1').to, 'sup: a');
  const p = autoDispatchPlan([urgent, busyOnB], cfgOf(down)).find(p => p.id === 'W-1');
  assert.equal(p.to, 'sup: b');
});

test('a record on the factory\'s own repo never dispatches to a stream, whatever its kind or owner (W-717: W-714 went to sup: stream-2)', async () => {
  const { isFactoryWork } = await import('../core/work.mjs');
  const rec = loose('W-714', { kind: 'build', repo: 'software-factory', owner: null });
  assert.ok(isFactoryWork(rec));
  const p = plan([rec])['W-714'];
  assert.equal(p.action, null);
  assert.match(p.reason, /factory developer/);
});

test("a record whose every assignment was cancelled holds no stream, whatever phase it still shows (W-770: W-693 held stream 2)", () => {
  const dropped = w('W-1', { phase: 'implementation', assignments: [{ id: 'R1', kind: 'discovery', status: 'superseded' }, { id: 'R2', kind: 'implementation', status: 'cancelled' }] });
  assert.equal(plan([dropped, w('W-2')])['W-2'].action, 'queue');
  const live = { ...dropped, assignments: [{ id: 'R2', kind: 'implementation', status: 'started' }] };
  assert.equal(plan([live, w('W-2')])['W-2'].action, null);
});

test('a record still in fixes after its last round finished, with its review queued on another stream, does not hold its own stream (W-784: W-699 R11 on stream-2)', async () => {
  const { busyStreams } = await import('../core/dispatch.mjs');
  const w = { id: 'W-699', kind: 'build', phase: 'fixes', stream: S2, head: 'h9',
    assignments: [{ id: 'R10', kind: 'review', status: 'queued', owner: 'sbx: stream-1' }, { id: 'R11', kind: 'fixes', status: 'done', owner: 'sbx: stream-2', history: [{ status: 'started', at: '2026-12-03T21:00:00Z' }] }],
    requests: [{ id: 'R11', type: 'fixes', head: 'h9', at: '2026-12-03T20:50:00Z', ack: { outcome: 'done', at: '2026-12-03T22:18:37Z' } }] };
  assert.equal(busyStreams([w], cfg).has(S2), false);
  const running = { ...w, assignments: [w.assignments[0], { ...w.assignments[1], status: 'started' }] };
  assert.equal(busyStreams([running], cfg).get(S2), 'W-699', 'a round still running holds it');
  const taken = { ...w, assignments: [w.assignments[0]], requests: [{ ...w.requests[0], ack: { outcome: 'received', at: '2026-12-03T22:00:00Z' } }] };
  assert.equal(busyStreams([taken], cfg).get(S2), 'W-699', 'a round acked but not yet recorded started still holds it (W-554)');
});

test('a record still in fixes whose last round was cancelled after its request was acked holds no stream, so ownerless work reaches it (W-1394: W-708 R59 held stream-2 for 5 days)', async () => {
  const { busyStreams } = await import('../core/dispatch.mjs');
  const w708 = { id: 'W-708', kind: 'build', phase: 'fixes', stream: S2, head: 'h1',
    assignments: [{ id: 'R55', kind: 'fixes', status: 'done', owner: 'sbx: stream-2' }, { id: 'R59', kind: 'fixes', status: 'cancelled', owner: 'sbx: stream-2', history: [{ status: 'queued', at: '2026-12-23T10:19:05Z' }] }],
    requests: [{ id: 'R59', type: 'fixes', head: 'h1', at: '2026-12-22T22:46:56Z', ack: { outcome: 'received', at: '2026-12-23T10:03:55Z' } }] };
  assert.equal(busyStreams([w708], cfg).has(S2), false);
  const busyS1 = w('W-1010', { phase: 'fixes', assignments: [{ id: 'R15', kind: 'fixes', status: 'started', owner: S1 }] });
  const p = plan([w708, busyS1, loose('W-1380', { owner: null, stream: null })])['W-1380'];
  assert.deepEqual([p.action, p.to], ['queue', S2]);
});

test('a resume its stream passed over for another job is told again once the stream is free (W-811: W-643 R7, M-6577)', async () => {
  const { resumeTold } = await import('../core/dispatch.mjs');
  const S = 'sup: stream-2', key = 'W-643/R7/v2';
  const parkedJob = { id: 'W-643', stream: S, assignments: [{ id: 'R7', status: 'blocked', version: 2, at: '2026-12-04T17:00:00Z', history: [{ status: 'queued', at: '2026-12-04T17:10:00Z' }, { status: 'started', at: '2026-12-04T17:40:00Z' }] }] };
  const other = started => ({ id: 'W-799', stream: S, assignments: [{ id: 'R1', status: 'blocked', version: 9, at: '2026-12-04T17:30:00Z', history: [{ status: 'queued', at: started }, { status: 'started', at: '2026-12-04T18:44:00Z' }] }] });
  const messages = { 'M-6577': { id: 'M-6577', to: S, about: { resume: key }, at: '2026-12-04T18:00:51.504Z', ackedAt: '2026-12-04T18:03:38Z', outcome: 'done' } };
  assert.equal(resumeTold({}, {}, key, S), false, 'never told');
  assert.equal(resumeTold({ 'W-643': parkedJob, 'W-799': other('2026-12-04T17:37:43Z') }, messages, key, S), true, 'told, and the stream ran nothing new since');
  assert.equal(resumeTold({ 'W-643': parkedJob, 'W-799': other('2026-12-04T18:05:13Z') }, messages, key, S), false, 'the stream started W-799 after the resume: tell it again');
});

// W-827: W-809's supervisor parked the record on #9302 (record-level wait) after acking its dispatch, with no job recorded;
// the acked dispatch kept sup: stream-1 "busy" while six reviews queued.
test('a record parked at record level with no job queued or running holds no stream, whatever its acked dispatch', async () => {
  const { busyStreams } = await import('../core/dispatch.mjs');
  const S = 'sup: stream-1', cfg = { supervisors: { [S]: { worker: 'sbx: stream-1' } } };
  const w = { id: 'W-809', phase: 'queued', stream: S, requests: [{ id: 'R2', type: 'dispatch', ack: { outcome: 'received', at: '2026-12-04T19:42:00Z' } }],
    assignments: [{ id: 'R1', kind: 'discovery', status: 'done' }], waitingOn: { who: '#9302', what: 'merges into production', by: S } };
  assert.equal(busyStreams([w], cfg).size, 0);
  assert.equal(busyStreams([{ ...w, waitingOn: null }], cfg).get(S), 'W-809', 'without the park, the acked dispatch still holds its stream');
  assert.equal(busyStreams([{ ...w, assignments: [...w.assignments, { id: 'R2', kind: 'implementation', status: 'started' }] }], cfg).get(S), 'W-809', 'a running job still holds it');
});

// W-791 (W-643 R14, 12-08): R14 was told to stream-2 at 20:23Z, which took W-708 R33 instead and never acked R14.
// Every past tell counted as held for good, so R14 sat in neither the queue nor held, and no stream was told again.
test('a fixes round its told stream passed over for another job goes back to the queue and is told to the free stream (W-791: W-643 R14)', async () => {
  const { toldRequests } = await import('../core/dispatch.mjs');
  const { inboxCommands } = await import('../core/inbox.mjs');
  const at = '2026-12-08T20:23:37.061Z';
  const r14 = loose('W-643', { phase: 'fixes', stream: S2, owner: S2, head: 'h1', links: { pr: 'https://github.com/acme-org/app/pull/9262' },
    assignments: [{ id: 'R13', kind: 'fixes', status: 'done' }, { id: 'R14', kind: 'fixes', status: 'queued', owner: null, at: '2026-12-08T20:28:20Z' }],
    requests: [{ id: 'R14', type: 'fixes', by: 'github', at: '2026-12-08T20:23:35Z', ack: null, head: 'h1', delivery: 'pending' }] });
  const r33 = started => loose('W-708', { phase: 'fixes', stream: S2, owner: S2, head: 'h7',
    assignments: [{ id: 'R33', kind: 'fixes', status: 'blocked', waitingOn: 'x', history: [{ status: 'queued', at: started }, { status: 'started', at: '2026-12-08T21:17:36Z' }] }] });
  const messages = { 'M-8241': { id: 'M-8241', to: S2, about: { requests: 'W-643/R14' }, at, ackedAt: '2026-12-08T20:26:00Z' } };
  const state = works => ({ work: Object.fromEntries(works.map(x => [x.id, x])), questions: {}, messages, notifications: {} });

  const before = [r14, r33('2026-12-08T20:20:00Z')];
  assert.deepEqual([...toldRequests(state(before).work, messages)], ['W-643/R14'], 'its stream started nothing after the tell: still told');

  const after = [r14, r33('2026-12-08T20:24:58Z')];
  const told = toldRequests(state(after).work, messages);
  assert.equal(told.has('W-643/R14'), false, 'its stream started W-708 after the tell');
  const p = autoDispatchPlan(after, { ...cfg, toldRequests: told }).find(x => x.id === 'W-643');
  assert.deepEqual([p.action, p.to, p.request], ['route', S1, 'W-643/R14']);

  const routed = { ...r14, stream: S1, owner: S1 };
  const sent = inboxCommands(state([routed, r33('2026-12-08T20:24:58Z')]), { supervisors: [S1, S2], seats: [] }, null).cmds
    .filter(c => c.payload.about?.requests === 'W-643/R14');
  assert.deepEqual(sent.map(c => c.payload.to), [S1], 'the free stream is told');

  const retold = { ...messages, 'M-9000': { id: 'M-9000', to: S1, about: { requests: 'W-643/R14' }, at: '2026-12-08T22:30:00Z' } };
  assert.equal(toldRequests(state([routed, r33('2026-12-08T20:24:58Z')]).work, retold).has('W-643/R14'), true, 'the new tell is judged on its own stream');
});

// W-891 (Alex 12-07): any seat runs Claude or Codex by config alone; the review agent is a setting, not a hard-coded check.
test('the internal review follows config.reviewAgent: Claude by default, Codex when the setting says so (W-891)', () => {
  const C = 'sup: claude-stream', X = 'sup: codex-stream';
  const sups = { [C]: { worker: 'sbx: c' }, [X]: { worker: 'sbx: x', agent: 'codex' } };
  const rec = loose('W-50', { phase: 'review', head: 'h1', stream: null, owner: null, links: { pr: 'https://github.com/acme-org/app/pull/50' },
    assignments: [{ id: 'R1', kind: 'implementation', status: 'done' }], requests: [{ id: 'R2', type: 'review', ack: null, head: 'h1', delivery: 'pending' }] });
  const to = c => autoDispatchPlan([rec], { supervisors: sups, ...c }).find(p => p.id === 'W-50').to;
  assert.equal(to({}), C);
  assert.equal(to({ reviewAgent: 'codex' }), X);
});

test('a routine Codex review waits for its worker to retune before the inbox delivers it', () => {
  const worker = 'sbx: stream-2';
  const standard = { model: 'gpt-6.2-sol', effort: 'medium' };
  const old = { model: 'gpt-6.2-astra', effort: 'high' };
  const config = { supervisors: { [S2]: { worker, agent: 'codex' } }, reviewAgent: 'codex',
    models: { worker: { codex: { ...standard, xhigh: old.model } } } };
  const review = loose('W-1007', { phase: 'rereview', owner: S2, effort: 'high', head: 'h',
    requests: [{ id: 'R9', type: 'review', head: 'h' }] });
  const state = { work: { [review.id]: review }, messages: {}, questions: {}, notifications: {} };
  const next = (work, running) => autoDispatchPlan([work], { ...config, running: { [S2]: running } });
  const notices = plan => inboxCommands(state, { supervisors: [S2], seats: [S2], heldRequests: heldRoundRequests(plan) }).cmds;

  const waiting = next(review, old);
  assert.equal(waiting[0].action, 'retune');
  assert.deepEqual(waiting[0].want, standard);
  assert.equal(notices(waiting).some(c => c.payload.about?.requests === 'W-1007/R9'), false);
  const ready = next(review, standard);
  assert.equal(ready[0].action, 'deliver');
  assert.equal(notices(ready).some(c => c.payload.about?.requests === 'W-1007/R9'), true);
  assert.deepEqual(next({ ...review, effort: 'xhigh' }, standard)[0].want, { ...old, effort: 'xhigh' });

  const parked = { ...review, requests: [], parked: [{ assignmentId: 'R9', cleared: true }],
    assignments: [{ id: 'R9', kind: 'review', owner: worker, status: 'blocked', waitingOn: 'W-1232' }] };
  assert.equal(next(parked, old)[0].action, 'retune');
  assert.equal(next(parked, standard)[0].action, 'resume');

  const queued = { ...review, assignments: [{ id: 'R9', kind: 'review', owner: worker, status: 'queued' }] };
  const fleet = { units: [{ id: 'stream', supervisor: { label: S2, status: 'idle' }, worker: { label: worker, status: 'idle' } }],
    watches: { idleQueues: { stream: 1 } }, now: 300002 };
  const idleNotices = reviewCanStart => inboxCommands({ ...state, work: { [queued.id]: queued } }, { supervisors: [S2], seats: [S2], reviewCanStart }, fleet).cmds;
  assert.equal(idleNotices(() => false).some(c => c.payload.about?.idleQueue), false);
  assert.equal(idleNotices(() => true).some(c => c.payload.about?.idleQueue), true);
  fleet.retuning = new Map([[S2, 'retuning']]);
  assert.equal(idleNotices(() => true).some(c => c.payload.about?.idleQueue), false);

  const board = openStore(':memory:').state;
  board.work[parked.id] = { ...parked, assignments: [{ ...parked.assignments[0], waitingOn: 'fresh worker session',
    history: [{ status: 'blocked', at: '2026-12-15T00:10:00Z' }] }] };
  board.messages['M-1'] = { to: S2, at: '2026-12-15T00:09:00Z', about: { reviewResumes: ['W-1007 R9'] } };
  assert.equal(derivedCtx(board, parked.id).parked[0].cleared, false);
  board.messages['M-1'].at = '2026-12-15T00:11:00Z';
  assert.equal(derivedCtx(board, parked.id).parked[0].cleared, true);
});

test('a notified review reserves the worker even before the supervisor records it started', () => {
  const active = w('W-1', { owner: S2, phase: 'review', assignments: [{ id: 'R2', kind: 'review', status: 'queued' }] });
  const next = w('W-2', { owner: S2, phase: 'rereview', head: 'h', requests: [{ id: 'R3', type: 'review', head: 'h' }] });
  const options = { supervisors: { [S2]: { worker: 'sbx: stream-2', agent: 'codex' } }, reviewAgent: 'codex',
    models: { worker: { codex: { model: 'gpt-6.2-sol', effort: 'medium' } } }, running: { [S2]: { model: 'gpt-6.2-astra', effort: 'xhigh' } } };
  assert.equal(autoDispatchPlan([active, next], options)[0].action, 'retune');
  const waiting = queuedForStream({ [active.id]: active, [next.id]: next }, S2);
  const drain = new Map(notifiedReviewHeads(waiting, { 'W-1/R2/v1': true }).map(d => [d.to, d.work]));
  assert.equal(drain.get(S2), 'W-1');
  assert.equal(autoDispatchPlan([active, next], { ...options, drain })[0].action, null);
});

test('routing rules read a seat agent only through core/agents.mjs, never a hard-coded comparison (W-891)', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['core/dispatch.mjs', 'core/api.mjs', 'fleet/factory.mjs', 'bin/bench.mjs', 'core/outcomes.mjs'])
    assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /\.agent\s*(===|!==|\|\|)\s*'(codex|claude)'/, f);
});

test("a seat's agent flipped in config.json reaches the running config without a restart; nothing else changes (W-891 item 2)", async () => {
  const { refreshAgents, streamAgent, reviewAgent } = await import('../core/agents.mjs');
  const running = { routing: { supervisors: { 'sup: a': { worker: 'sbx: a' }, 'sup: b': { worker: 'sbx: b', agent: 'codex' } } }, factory: { seats: [{ label: 'factory lead', kind: 'claude' }] } };
  const fresh = { reviewAgent: 'codex', routing: { supervisors: { 'sup: a': { worker: 'sbx: RENAMED', agent: 'codex' }, 'sup: b': { worker: 'sbx: b' }, 'sup: new': { agent: 'codex' } } }, factory: { seats: [{ label: 'factory lead', kind: 'codex' }] }, models: { worker: { claude: { model: 'sonnet' } } } };
  assert.deepEqual(refreshAgents(running, fresh).sort(), ['factory lead', 'models', 'reviewAgent', 'sup: a', 'sup: b']);
  assert.deepEqual(running.models, fresh.models, 'the models table applies without a restart too (W-1023)');
  assert.equal(streamAgent(running.routing.supervisors, 'sbx: a'), 'codex');
  assert.equal(streamAgent(running.routing.supervisors, 'sup: b'), 'claude');
  assert.equal(running.factory.seats[0].kind, 'codex');
  assert.equal(reviewAgent(running), 'codex');
  assert.equal(running.routing.supervisors['sup: a'].worker, 'sbx: a', 'only agent fields change');
  assert.equal(running.routing.supervisors['sup: new'], undefined, 'a new stream still needs a restart');
  assert.deepEqual(refreshAgents(running, fresh), [], 'a second read changes nothing');
});

test('W-908: the Enterprise pass uses the verified tag and skips a project whose events carry no tier (W-909)', async () => {
  const { scoutBrief } = await import('../core/scout.mjs');
  const brief = scoutBrief({ projects: ['built', 'built-rails-eu'], maxProposals: 3, enterprise: { query: 'built.customer_tier:cedar', projects: ['built'] } }, [], [], { project: 'built', pass: 'enterprise', start: 'a', end: 'b' });
  assert.match(brief, /is:unresolved environment:production built\.customer_tier:cedar/);
  assert.doesNotMatch(brief, /If the field is still unknown/);
});

test('W-908: a project outside scout.enterprise.projects gets no Enterprise pass, only general errors (W-909: EU has no tier)', () => {
  const cfg = { ...scfg, scout: { ...scfg.scout, enterprise: { query: 'built.customer_tier:cedar', projects: ['web'] } } };
  const history = [], seen = [];
  for (let i = 0; i < 3; i++) {
    const run = scoutPlan(history, [], cfg, NOW).create, { scan } = run.source;
    seen.push(`${scan.pass}/${scan.project}`);
    history.push(scout('W-' + (i + 1), { source: run.source, completion: { at: NOW, kind: 'no-change', evidence: 'Coverage: complete\nnone' } }));
  }
  assert.deepEqual(seen, ['enterprise/web', 'other/web', 'other/app-eu']);
});

test('a record in a repo the factory ignores is never dispatched (W-926: built-architecture)', () => {
  const p = autoDispatchPlan([loose('W-106', { repo: 'built-architecture' }), loose('W-107', { links: { pr: 'https://github.com/acme-org/built-architecture/pull/72' } })], { ...cfg, ignoreRepos: ['built-architecture'] });
  for (const id of ['W-106', 'W-107']) { const x = p.find(q => q.id === id); assert.equal(x.action, null); assert.match(x.reason, /ignores except for a job Alex asked for in his own words \(W-926\)/); }
});

test("in an ignored repo only the job Alex asked for in his own words dispatches; its review and fix rounds wait for him (W-982: W-980, built-architecture #72)", () => {
  const asked = { repo: 'built-architecture', alexAsked: 'Could we revert, then implement exactly as described by benny?' };
  const p = autoDispatchPlan([loose('W-980', asked), loose('W-981', { repo: 'built-architecture' })], { ...cfg, ignoreRepos: ['built-architecture'] });
  assert.ok(p.find(q => q.id === 'W-980').action, 'Alex asked for it');
  assert.equal(p.find(q => q.id === 'W-981').action, null, 'nobody asked: still ignored');
  const fixes = fixesWaiting('W-980', { ...asked, links: { pr: 'https://github.com/acme-org/built-architecture/pull/72' } });
  const x = autoDispatchPlan([fixes], { ...cfg, ignoreRepos: ['built-architecture'] }).find(q => q.id === 'W-980');
  assert.equal(x.action, null);
  assert.match(x.reason, /its fixes waits for Alex/);
});

test("a worker holding a started job is never restarted for another record's retune (W-987: W-918 R2 lost to W-967's retune)", async () => {
  const { startedOn } = await import('../core/dispatch.mjs');
  const works = { 'W-918': { id: 'W-918', assignments: [{ id: 'R1', status: 'done', owner: 'sbx: stream-1' }, { id: 'R2', status: 'started', owner: 'sbx: stream-1' }] },
    'W-967': { id: 'W-967', assignments: [{ id: 'R1', status: 'started', owner: 'sbx: stream-2' }] } };
  assert.equal(startedOn(works, ['sup: stream-1', 'sbx: stream-1']), 'W-918/R2');
  works['W-918'].assignments[1].status = 'blocked';
  assert.equal(startedOn(works, ['sup: stream-1', 'sbx: stream-1']), null, 'a parked job has its handoff: the worker is free');
});

test('Phase 5 priority score: off or with no deadlines and no dependents it keeps today\'s order; a near due date and waiting records lift work inside its tier, never past support', async () => {
  const { queueOrder, scoredOrder } = await import('../core/work.mjs');
  const at = '2026-12-10T00:00:00.000Z', nowMs = Date.parse(at);
  const blocker = { status: 'open', source: { type: 'changes_requested', at } };
  const base = () => [w('W-1', { priority: 5 }), w('W-2', { priority: 1 }), w('W-3', { priority: 3, findings: [blocker] }), w('W-4', { support: true, priority: 5 }), w('W-5', { hotfix: true }), w('W-6', { priority: 3 })];
  const ids = (xs, cmp) => [...xs].sort(cmp).map(x => x.id).join(' ');
  assert.equal(ids(base(), scoredOrder(base(), { nowMs })), ids(base(), queueOrder), 'no deadline, no dependents: same order as today');
  assert.equal(ids(base(), queueOrder), 'W-5 W-4 W-3 W-2 W-6 W-1');
  assert.equal(ids(base(), scoredOrder(base(), { due: new Map([['W-6', '2026-12-01']]), nowMs })), 'W-5 W-4 W-3 W-6 W-2 W-1', 'overdue priority 3 doubles (3 -> 6) past priority 1 (5), still behind support and a blocking review');
  assert.equal(ids(base(), scoredOrder(base(), { due: new Map([['W-6', '2026-12-31']]), nowMs })), ids(base(), queueOrder), 'due three weeks out: no lift');
  const waited = [...base(), ...['W-7', 'W-8', 'W-9', 'W-10'].map(id => w(id, { phase: 'implementation', deps: ['W-1'] }))];
  assert.equal(ids(base(), scoredOrder(waited, { nowMs })), 'W-5 W-4 W-3 W-2 W-1 W-6', 'four records waiting on W-1 lift it by 3 (1 -> 4), past priority 3');
});

test('Phase 5 priority score: an overdue due date keeps the full 2x for 30 days past due, then gives no lift (Alex 12-09)', async () => {
  const { priorityScore } = await import('../core/work.mjs');
  const nowMs = Date.parse('2026-12-09T12:00:00.000Z'), w = { priority: 3, findings: [] }, at = d => priorityScore(w, { due: new Date(nowMs + d * 86400000).toISOString(), nowMs });
  assert.deepEqual([at(-1), at(-30), at(-31), at(-130), priorityScore(w, { nowMs })], [6, 6, 3, 3, 3]);
});

test('a ready record with no owner is any stream\'s: the factory queues it on a free stream with no lead step, and keeps every hold (W-1382: W-1377 to W-1381)', () => {
  const free = loose('W-1', { owner: null });
  const p = plan([free])['W-1'];
  assert.equal(p.action, 'queue', 'ownerless means anyone can take it');
  assert.ok([S1, S2].includes(p.to));
  for (const [why, over] of [['an open question', { openQuestions: 1 }], ['a deferral', { externalDeps: [{ ref: 'deferred product', deferred: 'product', text: 'deferred to product' }] }], ['an open dependency', { openDeps: ['W-9'] }]])
    assert.equal(plan([loose('W-2', { owner: null, ...over })])['W-2'].action, null, `held by ${why}`);
});

test('the scout brief names a bin/obs issues window bin/obs accepts: --from/--to in whole UTC seconds, never --since over 7d (W-1434: W-1433)', () => {
  const brief = scoutBrief({ projects: ['built'], maxProposals: 3 }, [], ['W-5 (BUILT-1)'], { project: 'built', pass: 'other', start: '2026-12-18T09:00:00.000Z', end: '2026-12-29T05:00:00.000Z' });
  assert.match(brief, /`bin\/obs issues --from 2026-12-18T09:00:00Z --to 2026-12-29T05:00:00Z /);
  for (const [, n, unit] of brief.matchAll(/--since (\d+)([dw])/g)) assert.ok(n * (unit === 'w' ? 7 : 1) <= 7, `--since ${n}${unit} is refused by bin/obs`);
  for (const [, t] of brief.matchAll(/--(?:from|to) (\d[^`\s]*)/g)) assert.match(t, /^[0-9T:Z-]+$/, 'bin/obs to_epoch takes digits, T, colons, Z and dashes only');
});

test("every scout search command reads production issues only, EU on eu-prod (W-1620: W-1618 counted 3 issues across environments, 2 in production)", () => {
  const sc = { projects: ['built', 'built-rails-eu'], maxProposals: 3 };
  const scan = project => scoutBrief(sc, [], [], { project, pass: 'other', start: '2026-12-31T00:00:00.000Z', end: '2026-12-31T06:00:00.000Z' });
  for (const brief of [scan('built'), scan('built-rails-eu'), scoutBrief(sc, [])])
    for (const [cmd] of brief.matchAll(/`bin\/obs issues[^`]*`/g)) assert.match(cmd, /--query 'environment:production'/, cmd);
  assert.match(scan('built-rails-eu'), /`bin\/obs issues -e eu-prod --from/);
  assert.doesNotMatch(scan('built'), /-e eu-prod --from/);
});

test("an untiered project's scout pass never asks for an Enterprise split its events can't carry, so a missing tier isn't incomplete coverage (W-1470: W-1463, W-1469)", () => {
  const sc = { projects: ['built', 'built-rails-eu'], maxProposals: 3, enterprise: { query: 'built.customer_tier:cedar', projects: ['built'] } };
  const scan = project => ({ project, pass: 'other', start: '2026-12-29T18:00:00.000Z', end: '2026-12-30T01:00:00.000Z' });
  const eu = scoutBrief(sc, [], [], scan('built-rails-eu'));
  assert.doesNotMatch(eu, /Exclude verified Enterprise/);
  assert.match(eu, /missing tier is not a coverage gap/);
  assert.match(scoutBrief(sc, [], [], scan('built')), /Exclude verified Enterprise Client Error matches/, 'the tiered project keeps its split');
});

test("a tiered project's other pass reviews untagged events itself, so a missing tier doesn't send the window back for retries (W-1478: W-1440, W-1462, W-1475)", () => {
  const sc = { projects: ['built', 'built-rails-eu'], maxProposals: 3, enterprise: { query: 'built.customer_tier:cedar', projects: ['built'] } };
  const other = scoutBrief(sc, [], [], { project: 'built', pass: 'other', start: '2026-12-29T05:00:00.000Z', end: '2026-12-29T17:00:00.000Z' });
  assert.match(other, /no tier tag is not a verified match: review it here, and a missing tier is not a coverage gap/);
});
