import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTarget, routeOf, inferStream, eligibleRequests } from '../core/notifier.mjs';

const SUP = 'sup: stream-1 (support+sec)';
const agent = (over = {}) => ({ agent: 'claude', pane_id: 'w5:p24', label: SUP, agent_status: 'idle', interactive_ready: true, agent_session: { value: 'sess-1' }, ...over });
const T0 = Date.parse('2026-10-26T16:00:00Z');
const iso = ms => new Date(ms).toISOString();

test('a seat is deferred, not refused, when herdr returns no agent list', () => {
  const r = resolveTarget(null, SUP);
  assert.ok(!r.ok);
  assert.match(r.defer, / is unknown/);
});

test('a supervisor is found by its one pane label', () => {
  assert.equal(resolveTarget([agent(), agent({ pane_id: 'w9:p1', label: 'other' })], SUP).agent.pane_id, 'w5:p24');
  assert.match(resolveTarget([agent({ label: 'other' })], SUP).reason, /not running/);
  assert.match(resolveTarget([agent(), agent({ pane_id: 'w9:p1' })], SUP).reason, /Several/);
  assert.match(resolveTarget([agent({ agent: 'codex' })], SUP).reason, /not a claude agent/i);
});

test('busy, blocked, unknown or not interactive-ready defers', () => {
  for (const s of ['working', 'blocked', 'unknown']) assert.match(resolveTarget([agent({ agent_status: s })], SUP).defer, new RegExp(s));
  assert.match(resolveTarget([agent({ interactive_ready: false })], SUP).defer, /ready/);
  assert.equal(resolveTarget([agent({ agent_status: 'done' })], SUP).defer, undefined);
});


test('a record routes to its stream only; the stream is inferred once from its latest supervisor, never a reviewer pane', () => {
  const sups = [SUP, 'sup: stream-conf-stack'];
  const w = { owner: 'pr-8244-trusted-review', assignments: [{ owner: 'sup: stream-conf-stack' }, { owner: SUP }, { owner: 'pr-8244-trusted-review' }] };
  assert.equal(inferStream(w, sups), SUP);
  assert.equal(inferStream({ owner: 'pr-1-trusted-review', assignments: [] }, sups), null);
  assert.equal(inferStream({ owner: null, implementer: 'sup: stream-conf-stack' }, sups), 'sup: stream-conf-stack');
  assert.equal(routeOf({ ...w, stream: 'sup: stream-conf-stack' }, sups), 'sup: stream-conf-stack', 'the stream wins over any assignee');
  assert.equal(routeOf(w, sups), null, 'no stream recorded: unrouted, never guessed at send time');
  assert.equal(routeOf({ stream: 'sup: gone' }, sups), null);
});

const work = (over = {}) => ({ id: 'W-1', title: 'Fix it', phase: 'queued', head: null, requests: [{ id: 'R1', type: 'dispatch', at: iso(T0), delivery: 'written', ack: null }], ...over });

test('only current, unacked requests on live items are eligible', () => {
  assert.deepEqual(eligibleRequests({ 'W-1': work() }).map(x => `${x.work}/${x.request}`), ['W-1/R1']);
  assert.equal(eligibleRequests({ 'W-1': work({ phase: 'cancelled' }) }).length, 0, 'terminal');
  assert.equal(eligibleRequests({ 'W-1': work({ requests: [{ id: 'R1', type: 'dispatch', ack: { outcome: 'received' } }] }) }).length, 0, 'acked');
  assert.equal(eligibleRequests({ 'W-1': work({ phase: 'implementation' }) }).length, 0, 'dispatch no longer current');
  const rev = work({ phase: 'review', head: 'bbb', requests: [{ id: 'R2', type: 'review', head: 'aaa', ack: null }, { id: 'R3', type: 'review', head: 'bbb', ack: null }] });
  assert.deepEqual(eligibleRequests({ 'W-1': rev }).map(x => x.request), ['R3'], 'stale-head review skipped');
  assert.equal(eligibleRequests({ 'W-1': work({ synthetic: true }) }).length, 1, 'synthetic items are notified like any other');
});

import { planWorkerStops } from '../core/notifier.mjs';
const unit = status => ({ id: 'stream-1', supervisor: { label: SUP }, worker: { label: 'sbx: stream-1', ref: 'w5:p27', status } });
const busy = { 'W-60': { id: 'W-60', stream: SUP, phase: 'awaiting_human_approval', assignments: [{ id: 'R2', kind: 'discovery', status: 'started', version: 2 }] } };
const stops = (watch, status, now, works = busy) => planWorkerStops({ units: [unit(status)], works, watch, now, graceMs: 60000, supervisors: [SUP] });

test('a worker that stops while its stream has a started assignment wakes the supervisor once, after a grace period', () => {
  let w = stops({}, 'working', T0).watch;
  let r = stops(w, 'done', T0 + 30000); assert.deepEqual(r.due, [], 'inside the grace period: maybe between turns');
  r = stops(r.watch, 'done', T0 + 91000);
  assert.deepEqual(r.due.map(d => [d.to, d.work, d.assignment, d.worker]), [[SUP, 'W-60', 'R2', 'sbx: stream-1']]);
  r = stops(r.watch, 'idle', T0 + 120000); assert.deepEqual(r.due, [], 'one notice per stop');
  r = stops(stops(r.watch, 'working', T0 + 130000).watch, 'done', T0 + 140000);
  r = stops(r.watch, 'done', T0 + 201000); assert.equal(r.due.length, 1, 're-armed by working');
});

test('W-849: a worker idle since before its job started gets the grace period from the start, so a supervisor clearing it to brief the job is no stop', () => {
  const startAt = T0 + 600000;
  const job = { 'W-848': { id: 'W-848', stream: SUP, assignments: [{ id: 'R1', kind: 'implementation', status: 'started', version: 1, at: new Date(startAt).toISOString(), history: [] }] } };
  let w = stops({}, 'working', T0, {}).watch;
  w = stops(w, 'idle', T0 + 1000, {}).watch;
  let r = stops(w, 'idle', startAt + 2000, job);
  assert.deepEqual(r.due, [], 'two seconds after the start: the supervisor is still briefing it');
  assert.deepEqual(stops(stops(r.watch, 'working', startAt + 30000, job).watch, 'idle', startAt + 40000, job).due, [], 'it took the brief');
  assert.equal(stops(r.watch, 'idle', startAt + 61000, job).due.length, 1, 'still idle a minute after the start: the brief never landed');
});

test('no notice while blocked, with no started assignment, for a stop the board never saw start, or outside a configured stream', () => {
  const after = (status, works, from = 'working') => { let w = stops({}, from, T0, works).watch; w = stops(w, status, T0 + 1000, works).watch; return stops(w, status, T0 + 70000, works).due; };
  assert.deepEqual(after('blocked', busy), []);
  assert.deepEqual(after('done', { 'W-60': { ...busy['W-60'], assignments: [{ id: 'R2', kind: 'discovery', status: 'done' }] } }), []);
  assert.deepEqual(after('done', { 'W-9': { id: 'W-9', stream: SUP, assignments: [{ id: 'R1', kind: 'review', owner: 'pr-1-trusted-review', status: 'started' }] } }), [], 'a review in a reviewer pane is not the worker');
  assert.equal(after('done', { 'W-9': { id: 'W-9', stream: SUP, assignments: [{ id: 'R1', kind: 'review', owner: 'sbx: stream-1', status: 'started' }] } }).length, 1, 'an internal review the worker runs counts');
  assert.deepEqual(planWorkerStops({ units: [unit('done')], works: busy, watch: { 'stream-1': { armed: true, stoppedAt: T0 } }, now: T0 + 70000, graceMs: 60000, supervisors: [] }).due, []);
});

import { planIdleQueues } from '../core/notifier.mjs';
test('a stream left idle with an acked, queued assignment wakes its supervisor once, after a grace period', () => {
  const u = (sup, wk) => [{ id: 'stream-1', supervisor: { label: SUP, status: sup }, worker: { label: 'sbx: stream-1', status: wk } }];
  const works = { 'W-82': { id: 'W-82', stream: SUP, assignments: [{ id: 'R4', kind: 'review', status: 'done' }] },
    'W-111': { id: 'W-111', stream: SUP, assignments: [{ id: 'R1', kind: 'implementation', status: 'queued', version: 1 }] } };
  const plan = (watch, sent, now, units = u('done', 'done'), w = works) => planIdleQueues({ units, works: w, watch, sent, now, graceMs: 300000, supervisors: [SUP] });
  let r = plan({}, {}, T0); assert.deepEqual(r.due, [], 'inside the grace period');
  r = plan(r.watch, {}, T0 + 301000);
  assert.deepEqual(r.due.map(d => [d.to, d.work, d.assignment, d.key]), [[SUP, 'W-111', 'R1', 'W-111/R1/v1']]);
  assert.deepEqual(plan(r.watch, { 'W-111/R1/v1': {} }, T0 + 400000).due, [], 'one notice per queued assignment');
  assert.deepEqual(plan({}, {}, T0 + 301000, u('working', 'done')).due, [], 'the supervisor is mid-turn');
  assert.deepEqual(plan(plan({}, {}, T0, u('done', 'blocked')).watch, {}, T0 + 301000, u('done', 'blocked')).due, [], 'the worker is at a dialog');
  const running = { ...works, 'W-32': { id: 'W-32', stream: SUP, assignments: [{ id: 'R3', kind: 'fixes', status: 'started' }] } };
  assert.deepEqual(plan(plan({}, {}, T0, u('done', 'done'), running).watch, {}, T0 + 301000, u('done', 'done'), running).due, [], 'the stream has started work');
  const scouting = { ...works, 'W-40': { id: 'W-40', kind: 'scout', stream: SUP, assignments: [{ id: 'R1', kind: 'discovery', status: 'started' }] } };
  assert.deepEqual(plan(plan({}, {}, T0, u('done', 'done'), scouting).watch, {}, T0 + 301000, u('done', 'done'), scouting).due.map(d => d.work), ['W-111'], 'a running scout never holds the stream');
  const parked = { ...works, 'W-32': { id: 'W-32', stream: SUP, assignments: [{ id: 'R5', kind: 'fixes', status: 'blocked' }] } };
  assert.equal(plan(plan({}, {}, T0, u('done', 'done'), parked).watch, {}, T0 + 301000, u('done', 'done'), parked).due.length, 1, 'work blocked on a person does not hold the stream');
});

test('a dispatch acked received with no assignment since wakes its idle supervisor once to brief its worker (W-651)', () => {
  const units = [{ id: 'u2', supervisor: { label: SUP, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle' } }];
  const req = { id: 'R1', type: 'dispatch', at: '2026-11-21T10:14:00Z', ack: { outcome: 'received', at: '2026-11-21T10:34:00Z' } };
  const rec = assignments => ({ 'W-650': { id: 'W-650', kind: 'scout', phase: 'queued', stream: SUP, requests: [req], assignments } });
  const plan = (works, sent = {}) => planIdleQueues({ units, works, watch: { u2: 0 }, sent, now: 600000, supervisors: [SUP] });
  assert.deepEqual(plan(rec([])).due.map(d => [d.work, d.assignment, d.acked, d.key]), [['W-650', 'R1', true, 'W-650/R1/acked']]);
  assert.deepEqual(plan(rec([]), { 'W-650/R1/acked': {} }).due, [], 'one notice per acked dispatch');
  assert.deepEqual(plan(rec([{ id: 'R1', status: 'started', at: '2026-11-21T10:35:00Z' }])).due, [], 'an assignment recorded after the request settles it');
});

test('a review or fixes round acked received with no assignment since wakes its idle stream once; a superseded one does not (W-791: W-708 R20, W-643 R4)', () => {
  const units = [{ id: 'u2', supervisor: { label: SUP, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle' } }];
  const req = { id: 'R20', type: 'review', at: '2026-12-04T02:43:43Z', head: 'abc', ack: { outcome: 'received', at: '2026-12-04T02:43:50Z' } };
  const rec = (over = {}) => ({ 'W-708': { id: 'W-708', phase: 'rereview', head: 'abc', stream: SUP, requests: [req], assignments: [], ...over } });
  const plan = works => planIdleQueues({ units, works, watch: { u2: 0 }, sent: {}, now: 600000, supervisors: [SUP] });
  assert.deepEqual(plan(rec()).due.map(d => [d.work, d.assignment, d.kind, d.acked]), [['W-708', 'R20', 'review', true]]);
  assert.deepEqual(plan(rec({ head: 'def' })).due, [], 'a review of an older head is stale');
  assert.deepEqual(plan(rec({ assignments: [{ id: 'R9', kind: 'review', status: 'started', at: '2026-12-04T03:06:00Z' }] })).due, [], 'started since');
});

test('a cancelled round settles its own request, so the stream is not told to brief it again; a different round cancelled since does not (W-1418: W-708 R57; W-1382: W-1003 R9)', () => {
  const req = (id = 'R57') => ({ id, type: 'fixes', at: '2026-12-19T06:54:00Z', head: 'abc', ack: { outcome: 'received', at: '2026-12-19T10:03:16Z' } });
  const works = (id, assignments) => ({ 'W-708': { id: 'W-708', phase: 'fixes', head: 'abc', stream: SUP, requests: [req(id)], assignments } });
  const plan = (w, worker) => planIdleQueues({ units: [{ id: 'u1', supervisor: { label: SUP, status: 'idle' }, worker: { label: 'sbx: stream-2', status: 'idle', ...worker } }], works: w, watch: { u1: 0 }, sent: {}, now: 600000, supervisors: [SUP] });
  assert.deepEqual(plan(works('R57', [{ id: 'R57', kind: 'fixes', status: 'cancelled', at: '2026-12-19T10:18:41Z' }])).due, [], 'R57 cancelled: its request is settled');
  const other = works('R58', [{ id: 'R57', kind: 'fixes', status: 'cancelled', at: '2026-12-19T22:36:04Z' }]);
  assert.deepEqual(plan(other).due.map(d => [d.work, d.assignment, d.kind, d.acked]), [['W-708', 'R58', 'fixes', true]]);
  assert.deepEqual(plan(other, { loginNeeded: 'Login reached its time limit' }).due, [], 'a logged-out stream is not told to brief its worker');
});

test("a supervisor restarted fresh is told every round on its stream nobody started: queued, acked but unbriefed, and unacked (W-791: sup: stream-1, 12-04 02:57Z)", async () => {
  const { openRounds } = await import('../core/notifier.mjs');
  const works = {
    'W-699': { id: 'W-699', phase: 'rereview', head: 'h1', stream: SUP, requests: [], assignments: [{ id: 'R10', kind: 'review', status: 'queued' }] },
    'W-708': { id: 'W-708', phase: 'rereview', head: 'h2', stream: SUP, requests: [{ id: 'R20', type: 'review', at: '2026-12-04T02:43:43Z', head: 'h2', ack: { outcome: 'received' } }], assignments: [] },
    'W-447': { id: 'W-447', phase: 'fixes', head: 'h3', stream: SUP, requests: [{ id: 'R3', type: 'fixes', at: '2026-12-04T02:57:00Z', head: 'h3', ack: null }], assignments: [] },
    'W-9': { id: 'W-9', phase: 'fixes', head: 'h4', stream: 'sup: other', requests: [{ id: 'R1', type: 'fixes', head: 'h4', ack: null }], assignments: [] },
  };
  assert.deepEqual(openRounds(works, SUP), ['W-699 R10 (review, queued)', 'W-708 R20 (review, acked, never started)', 'W-447 R3 (fixes, not acked)']);
});

test('a dispatch nobody acked wakes its idle stream once more, since acking the notice alone leaves it stranded (W-786: W-664 R1, 11 days)', () => {
  const units = [{ id: 'u2', supervisor: { label: SUP, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle' } }];
  const rec = (over = {}) => ({ 'W-664': { id: 'W-664', kind: 'scout', phase: 'queued', stream: SUP, requests: [{ id: 'R1', type: 'dispatch', at: '2026-11-22T14:35:31Z', ack: null }], assignments: [], ...over } });
  const plan = (works, sent = {}) => planIdleQueues({ units, works, watch: { u2: 0 }, sent, now: 600000, supervisors: [SUP] });
  assert.deepEqual(plan(rec()).due.map(d => [d.work, d.assignment, d.unacked, d.key]), [['W-664', 'R1', true, 'W-664/R1/unacked']]);
  assert.deepEqual(plan(rec(), { 'W-664/R1/unacked': {} }).due, [], 'once per request');
  assert.deepEqual(plan(rec({ phase: 'cancelled' })).due, [], 'only while still queued');
});

test('a queued assignment says what holds its stream: started work, a busy pane, or the wake-up the board has scheduled', async () => {
  const { streamHold } = await import('../core/notifier.mjs');
  const to = 'sup: s1', u = { id: 'u1', supervisor: { label: to, status: 'idle' }, worker: { label: 'sbx: s1', status: 'idle' } };
  const works = { 'W-82': { id: 'W-82', stream: to, assignments: [{ id: 'R5', status: 'started' }] }, 'W-71': { id: 'W-71', stream: to, assignments: [{ id: 'R2', status: 'queued' }] } };
  assert.match(streamHold(u, works), /W-82 R5/);
  assert.match(streamHold({ ...u, worker: { label: 'sbx: s1', status: 'working' } }, { 'W-71': works['W-71'] }), /sbx: s1 is working/);
  assert.equal(streamHold(u, { 'W-71': works['W-71'] }), null);
});

test('a priority record queued on a free stream starts before older queued work', async () => {
  const { planIdleQueues } = await import('../core/notifier.mjs');
  const S = 'sup: s1', q = (id, priority) => ({ id, stream: S, priority, assignments: [{ id: 'R1', kind: 'implementation', status: 'queued', version: 1 }] });
  const units = [{ id: 'u1', supervisor: { label: S, status: 'idle' }, worker: { label: 'sbx: s1', status: 'idle' } }];
  const { due } = planIdleQueues({ units, works: { 'W-5': q('W-5', 3), 'W-9': q('W-9', 1) }, watch: { u1: 0 }, now: 600000, supervisors: [S] });
  assert.equal(due[0].work, 'W-9');
});

test('a worker stop names the most recently started assignment, not the newest record', async () => {
  const { planWorkerStops } = await import('../core/notifier.mjs');
  const S = 'sup: s', started = at => ({ status: 'queued', at }); // the reducer records the status left
  const works = {
    'W-1': { id: 'W-1', stream: S, assignments: [{ id: 'R2', kind: 'review', owner: 'sbx: s', status: 'started', history: [started('2026-11-03T00:02:38Z')] }] },
    'W-2': { id: 'W-2', stream: S, assignments: [{ id: 'R1', kind: 'implementation', status: 'started', history: [started('2026-11-02T23:43:35Z')] }] },
  };
  const u = status => ({ id: 'u', supervisor: { label: S, status: 'idle' }, worker: { label: 'sbx: s', status } });
  const t = Date.parse('2026-11-03T00:10:00Z');
  const { watch } = planWorkerStops({ units: [u('working')], works, now: t, supervisors: [S] });
  const a = planWorkerStops({ units: [u('idle')], works, watch, now: t, supervisors: [S] });
  const { due } = planWorkerStops({ units: [u('idle')], works, watch: a.watch, now: t + 120000, supervisors: [S] });
  assert.deepEqual(due.map(d => `${d.work}/${d.assignment}`), ['W-1/R2']);
});

test('after a restart, a worker already stopped with a started assignment still messages its supervisor', async () => {
  const { planWorkerStops } = await import('../core/notifier.mjs');
  const S = 'sup: s', works = { 'W-1': { id: 'W-1', stream: S, assignments: [{ id: 'R1', kind: 'implementation', status: 'started' }] } };
  const u = { id: 'u', supervisor: { label: S, status: 'idle' }, worker: { label: 'sbx: s', status: 'idle' } };
  const a = planWorkerStops({ units: [u], works, now: 0, supervisors: [S] });
  const { due } = planWorkerStops({ units: [u], works, watch: a.watch, now: 120000, supervisors: [S] });
  assert.deepEqual(due.map(d => d.work), ['W-1']);
});

test('every automated notice a seat receives carries the one factory prefix', async () => {
  const { wakeText } = await import('../core/wake.mjs');
  const { PREFIX } = await import('../core/notifier.mjs');
  assert.ok(wakeText({ seat: 's', ids: ['M-1'], reminder: false }).startsWith(`${PREFIX} `));
});

test('an idle seat that owns open records is pestered after a grace period, then again every repeat, until it works', async () => {
  const { planIdleOwners } = await import('../core/notifier.mjs');
  const works = { 'W-9': { id: 'W-9', title: 'Fix the poller', phase: 'ready', stream: 'dev' }, 'W-3': { id: 'W-3', title: 'Old', phase: 'done', stream: 'dev' },
    'W-5': { id: 'W-5', title: 'Held', phase: 'ready', stream: 'dev', waitingOn: 'TB-1' } };
  const seat = status => [{ label: 'dev', status }];
  const run = (watch, status, now) => planIdleOwners({ seats: seat(status), works, watch, now, graceMs: 600000, repeatMs: 1800000 });
  let r = run({}, 'idle', T0); assert.deepEqual(r.due, [], 'just went idle');
  r = run(r.watch, 'idle', T0 + 600000); assert.deepEqual(r.due.map(d => [d.to, d.work, d.count]), [['dev', 'W-9', 1]]);
  r = run(r.watch, 'idle', T0 + 900000); assert.deepEqual(r.due, [], 'no repeat inside the repeat window');
  r = run(r.watch, 'done', T0 + 2400000); assert.equal(r.due.length, 1, 'pestered again');
  r = run(r.watch, 'working', T0 + 2500000); assert.deepEqual([r.due, r.watch], [[], {}], 'working clears the watch');
  assert.deepEqual(planIdleOwners({ seats: seat('idle'), works: { 'W-3': works['W-3'] }, watch: {}, now: T0 }).due, [], 'nothing open, nothing to say');
});

test('a host stream with no paired worker is woken when the worker its started job names stops', () => {
  const host = { id: 'host', supervisor: { label: 'sup: host' }, worker: null };
  const works = { 'W-234': { id: 'W-234', stream: 'sup: host', assignments: [{ id: 'R2', kind: 'review', owner: 'w234-create-task', status: 'started' }] } };
  const others = [{ label: 'w234-create-task', ref: 'w31:p1', status: 'done' }];
  const r = planWorkerStops({ units: [host], others, works, watch: { 'host/w234-create-task': { armed: true, stoppedAt: T0 } }, now: T0 + 70000, graceMs: 60000, supervisors: ['sup: host'] });
  assert.deepEqual(r.due.map(d => [d.to, d.work, d.assignment, d.worker]), [['sup: host', 'W-234', 'R2', 'w234-create-task']]);
});

test("a host worker whose own job is closed sends no stop notice, even when the stream's one started job is another record's (W-780: w768-teamtailor-plan beside W-559 R1)", () => {
  const host = { id: 'host', supervisor: { label: 'sup: host', workspace: 'Host' }, worker: null };
  const works = { 'W-768': { id: 'W-768', stream: 'sup: host', assignments: [{ id: 'R1', kind: 'implementation', owner: 'w768-teamtailor-plan', status: 'done' }] },
    'W-559': { id: 'W-559', stream: 'sup: host', assignments: [{ id: 'R1', kind: 'implementation', owner: 'w559-kay-adp-rm', status: 'started' }] } };
  const stop = label => planWorkerStops({ units: [host], others: [{ label, status: 'done', workspace: 'Host' }], works, watch: { [`host/${label}`]: { armed: true, stoppedAt: T0 } }, now: T0 + 70000, graceMs: 60000, supervisors: ['sup: host'] }).due;
  assert.deepEqual(stop('w768-teamtailor-plan'), []);
  assert.deepEqual(stop('w559-kay-adp-rm').map(d => [d.work, d.assignment]), [['W-559', 'R1']]);
});

test("a codex worker's pane can be woken when its seat runs codex, and nowhere else", () => {
  const W = 'sbx: stream-2', codex = agent({ agent: 'codex', label: W });
  assert.equal(resolveTarget([codex], W, 'codex').ok, true);
  assert.match(resolveTarget([codex], W).reason, /not a claude agent/i);
  assert.match(resolveTarget([agent({ label: W })], W, 'codex').reason, /not a codex agent/i);
});

test("a host worker whose job still names the supervisor as owner is found in the supervisor's workspace, so its stop still wakes it (W-362: W-354 R1)", () => {
  const T = 1_000_000;
  const host = { id: 'host', supervisor: { label: 'sup: host', workspace: 'Host' }, worker: null };
  const works = { 'W-354': { id: 'W-354', stream: 'sup: host', assignments: [{ id: 'R1', kind: 'implementation', owner: 'sup: host', status: 'started' }] } };
  const others = [{ label: 'tw-41503361-acme-req-submit', status: 'done', workspace: 'Host' }, { label: 'board lead', status: 'idle', workspace: 'Services' }];
  const r = planWorkerStops({ units: [host], others, works, watch: { 'host/tw-41503361-acme-req-submit': { armed: true, stoppedAt: T } }, now: T + 70000, graceMs: 60000, supervisors: ['sup: host'] });
  assert.deepEqual(r.due.map(d => [d.to, d.work, d.assignment, d.worker]), [['sup: host', 'W-354', 'R1', 'tw-41503361-acme-req-submit']]);
  const two = [...others, { label: 'tw-other', status: 'working', workspace: 'Host' }];
  // W-487: "no guess" between two panes dropped a second worker's stop; each pane is watched, and the working one isn't stopped.
  assert.deepEqual(planWorkerStops({ units: [host], others: two, works, watch: { 'host/tw-41503361-acme-req-submit': { armed: true, stoppedAt: T } }, now: T + 70000, graceMs: 60000, supervisors: ['sup: host'] }).due.map(d => d.worker), ['tw-41503361-acme-req-submit']);
});

test('two host workers on one stream: each stop wakes the supervisor, naming the job its pane label carries (W-487: W-376 R1 phase 2 beside W-481 R1)', () => {
  const T = 1_000_000;
  const host = { id: 'host', supervisor: { label: 'sup: host', workspace: 'Host' }, worker: null };
  const works = { 'W-376': { id: 'W-376', stream: 'sup: host', assignments: [{ id: 'R1', kind: 'implementation', owner: 'sup: host', status: 'started', history: [{ status: 'started', at: '2026-11-13T21:58:00Z' }] }] },
    'W-481': { id: 'W-481', stream: 'sup: host', assignments: [{ id: 'R1', kind: 'implementation', owner: 'sup: host', status: 'started', history: [{ status: 'started', at: '2026-11-13T21:58:37Z' }] }] } };
  const pane = (label, status) => ({ label, status, workspace: 'Host' });
  const plan = (others, watch, now) => planWorkerStops({ units: [host], others, works, watch, now, graceMs: 60000, supervisors: ['sup: host'] });
  let r = plan([pane('w376-mutation-action-plan', 'working'), pane('w481-mutation-gaps-6', 'working')], {}, T);
  r = plan([pane('w376-mutation-action-plan', 'done'), pane('w481-mutation-gaps-6', 'working')], r.watch, T + 10000);
  r = plan([pane('w376-mutation-action-plan', 'done'), pane('w481-mutation-gaps-6', 'working')], r.watch, T + 80000);
  assert.deepEqual(r.due.map(d => [d.work, d.assignment, d.worker]), [['W-376', 'R1', 'w376-mutation-action-plan']]);
  r = plan([pane('w376-mutation-action-plan', 'done'), pane('w481-mutation-gaps-6', 'done')], r.watch, T + 90000);
  r = plan([pane('w376-mutation-action-plan', 'done'), pane('w481-mutation-gaps-6', 'done')], r.watch, T + 160000);
  assert.deepEqual(r.due.map(d => [d.work, d.worker]), [['W-481', 'w481-mutation-gaps-6']], 'the second stop too, and the first is not repeated');
});

test('local-head hears once per head that pushed factory commits are not live until the server restarts (W-732)', async () => {
  const { serverBehindNote } = await import('../core/notifier.mjs');
  const now = Date.parse('2026-12-02T19:05:00Z'); // Wednesday 12:05 in Denver: the midday window (W-814)
  const commits = [{ sha: 'f27f630', at: Date.parse('2026-12-02T01:04:12Z'), subject: 'Heal leaves a record alone (W-728)' }, { sha: '57acef7', at: Date.parse('2026-12-01T22:18:53Z'), subject: 'Sandbox baseline (W-722)' }];
  const note = serverBehindNote({ boot: '157f4a2', commits, messages: {}, now });
  assert.equal(note.to, 'local-head');
  assert.match(note.text, /running 157f4a2.*2 newer commit\(s\).*f27f630 Heal.*57acef7 Sandbox/);
  assert.match(note.restart.reason, /12:00 restart window.*f27f630/, 'the factory queues the restart itself (Alex 12-08), nobody asks Alex');
  assert.doesNotMatch(note.text, /ask Alex/);
  assert.equal(serverBehindNote({ boot: '157f4a2', commits, messages: { m: { about: note.about } }, now }), null, 'once per head');
  assert.equal(serverBehindNote({ boot: '157f4a2', commits: [], messages: {}, now }), null, 'nothing newer');
  assert.equal(serverBehindNote({ boot: '157f4a2', commits: [{ ...commits[0], at: now - 60000 }], messages: {}, now }), null, 'waits for a burst of commits to settle');
});

test('restart asks are batched: a non-urgent commit waits for the midday or end-of-day window, an urgent one is told at once (W-814)', async () => {
  const { serverBehindNote, restartWindow } = await import('../core/notifier.mjs');
  const at = iso => Date.parse(iso), boot = '6b7eeb6';
  const fix = { sha: 'aaa1111', at: at('2026-12-04T15:00:00Z'), subject: 'Tidy a log line (W-900)' };
  const hot = { sha: 'bbb2222', at: at('2026-12-04T15:30:00Z'), subject: 'Stop a wrong dispatch (W-901)', urgent: true };
  const note = (commits, now, messages = {}) => serverBehindNote({ boot, commits, messages, now: at(now) });
  assert.equal(restartWindow(at('2026-12-04T19:30:00Z')), '2026-12-04@12', 'Friday 12:30 Denver');
  assert.equal(restartWindow(at('2026-12-05T00:10:00Z')), '2026-12-04@17', 'Friday 17:10 Denver');
  assert.equal(restartWindow(at('2026-12-04T21:00:00Z')), null, '14:00 Denver: between windows');
  assert.equal(restartWindow(at('2026-12-05T19:30:00Z')), null, 'Saturday: no windows');
  assert.equal(note([fix], '2026-12-04T16:00:00Z'), null, '09:00 Denver: a non-urgent fix waits');
  const midday = note([fix], '2026-12-04T19:05:00Z');
  assert.match(midday.text, /aaa1111 Tidy.*12:00 restart window/);
  assert.equal(note([fix], '2026-12-04T19:40:00Z', { m: { about: midday.about } }), null, 'once per window');
  const later = { ...fix, sha: 'ccc3333', at: at('2026-12-04T19:20:00Z') };
  assert.equal(note([later, fix], '2026-12-04T19:45:00Z', { m: { about: midday.about } }), null, 'a fix landing after the midday ask waits for 17:00');
  assert.match(note([later, fix], '2026-12-05T00:05:00Z', { m: { about: midday.about } }).text, /2 newer commit.*17:00 restart window/);
  const now = note([hot, fix], '2026-12-04T16:00:00Z');
  assert.match(now.text, /bbb2222 \(urgent\) Stop.*aaa1111 Tidy.*bbb2222 is urgent, so ask now/, 'urgent: at once, listing everything pending');
  assert.equal(note([hot, fix], '2026-12-04T16:30:00Z', { m: { about: now.about } }), null, 'an urgent commit is told once');
});

test('a worker stop told before a factory restart is not told again after it (21:16Z: W-562/R16 told at 20:41, again at boot)', async () => {
  const { loadNotifierCache, saveNotifierCache } = await import('../core/notifier-cache.mjs');
  const { mkdtempSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const path = join(mkdtempSync(join(tmpdir(), 'spamton-cache-')), 'notifier-cache.json');
  let r = stops(stops({}, 'working', T0).watch, 'done', T0 + 30000);
  r = stops(r.watch, 'done', T0 + 91000);
  assert.equal(r.due.length, 1, 'told once before the restart');
  saveNotifierCache(path, { watches: { workerStops: r.watch }, woken: { [SUP]: { at: T0, ids: ['M-1'] } } });
  const booted = loadNotifierCache(path);
  const afterBoot = watch => stops(stops(watch, 'done', T0 + 600000).watch, 'done', T0 + 670000).due;
  assert.deepEqual(afterBoot(booted.watches.workerStops), [], 'not re-told after boot');
  assert.equal(afterBoot({}).length, 1, 'without the cache, boot re-tells it');
  assert.deepEqual(booted.woken[SUP].ids, ['M-1']);
  assert.deepEqual(loadNotifierCache(path + '.missing'), { watches: {}, woken: {} }, 'a first boot starts empty');
});

test('a host worker that clears its dialog and finishes a parked job wakes its supervisor; one that stops as it is parked does not (W-1016: W-599 R12)', async () => {
  const { planWorkerStops } = await import('../core/notifier.mjs');
  const S = 'sup: host', L = 'w599-r12-merge', park = Date.parse('2026-12-09T23:04:43Z');
  const host = { id: 'host', supervisor: { label: S, workspace: 'Host' }, worker: null };
  const works = { 'W-599': { id: 'W-599', stream: S, assignments: [{ id: 'R12', kind: 'fixes', owner: L, status: 'blocked', version: 5,
    history: [{ status: 'queued', at: '2026-12-09T23:04:31Z' }, { status: 'started', at: '2026-12-09T23:04:43Z' }] }] } };
  const run = (steps, watch = {}) => {
    let due = [];
    for (const [status, now] of steps) {
      const r = planWorkerStops({ units: [host], others: [{ label: L, status, workspace: 'Host' }], works, watch, now, graceMs: 60000, supervisors: [S] });
      watch = r.watch; due = [...due, ...r.due];
    }
    return due;
  };
  const finished = run([['blocked', park + 1000], ['working', park + 300000], ['idle', park + 600000], ['idle', park + 700000]]);
  assert.deepEqual(finished.map(d => [d.to, d.work, d.assignment, d.parked]), [[S, 'W-599', 'R12', true]]);
  assert.deepEqual(run([['working', park + 1000], ['idle', park + 20000], ['idle', park + 600000]]), [], 'wrapping up as it is parked');
  assert.deepEqual(run([['idle', park + 1000], ['idle', park + 600000]]), [], 'already stopped when parked');
});
