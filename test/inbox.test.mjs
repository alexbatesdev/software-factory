import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../core/store.mjs';
import { inboxCommands } from '../core/inbox.mjs';

const S1 = 'sup: stream-1', R = 'questions router';
const cfg = { supervisors: [S1], seats: [S1, R, 'local-head'], router: R };
const ctx = (by = 'test') => ({ now: '2026-10-30T19:00:00.000Z', by });
const work = (over = {}) => ({ id: 'W-1', title: 'Fix it', phase: 'queued', stream: S1, head: null, requests: [{ id: 'R1', type: 'dispatch', at: 'x', ack: null }], assignments: [], updates: [], ...over });
const store = (state = {}) => {
  const s = openStore();
  for (const [c, recs] of Object.entries(state)) for (const [k, v] of Object.entries(recs)) s.append({ kind: 'import', target: `${c}/${k}`, payload: v }, ctx('import'));
  return s;
};
const plan = (s, fleet) => inboxCommands(s.state, cfg, fleet);

test('each open request is messaged to its stream once, and never again after V1 already told it', () => {
  const s = store({ work: { 'W-1': work() } });
  const [c] = plan(s).cmds;
  assert.deepEqual([c.payload.to, c.payload.about], [S1, { requests: 'W-1/R1' }]);
  s.append(c, ctx('board'));
  assert.deepEqual(plan(s).cmds, []);
  const v1 = store({ work: { 'W-1': work() }, notifications: { 'N-1': { status: 'submitted', requests: ['W-1/R1'] } } });
  assert.deepEqual(plan(v1).cmds, [], 'a V1 notice counts as told');
  const shadow = store({ work: { 'W-1': work() }, notifications: { 'N-1': { status: 'submitted', at: '2026-10-31', requests: ['W-1/R1'] } } });
  assert.equal(inboxCommands(shadow.state, { ...cfg, v1Before: '2026-10-30' }).cmds.length, 1, 'shadow decides for itself after it started');
});

test("an answer goes to the router's pick, else a seat that asked, else the record's stream, else the router", () => {
  const answered = (from, extra = {}) => ({ status: 'answered', from, work: 'W-1', answer: { choice: 'a', at: 'z', ...extra } });
  const s = store({ work: { 'W-1': work({ requests: [] }), 'W-2': work({ id: 'W-2', stream: null, requests: [] }) },
    questions: { 'TB-1': answered('local-head'), 'TB-2': answered('reaped pane'), 'TB-3': { ...answered('reaped pane'), work: 'W-2' }, 'TB-4': answered('local-head', { routeTo: S1 }) } });
  const to = Object.fromEntries(plan(s).cmds.reverse().map(c => [c.payload.about.answers, c.payload.to])); // the first message per answer
  assert.deepEqual(to, { 'TB-1': 'local-head', 'TB-2': S1, 'TB-3': R, 'TB-4': S1 });
});

test("an answer asked by another seat also reaches the record's owner, once (W-243: TB-158 went to local-head only)", () => {
  const s = store({ work: { 'W-1': work({ requests: [] }) }, questions: { 'TB-1': { status: 'answered', from: 'local-head', work: 'W-1', answer: { choice: 'a', at: 'z' } } } });
  assert.deepEqual(plan(s).cmds.map(c => c.payload.to).sort(), ['local-head', S1].sort());
  for (const c of plan(s).cmds) s.append(c, ctx('board'));
  assert.deepEqual(plan(s).cmds, []);
});

test('a worker that stops with a started assignment messages its supervisor once', () => {
  const s = store({ work: { 'W-1': work({ phase: 'implementation', requests: [], assignments: [{ id: 'R1', kind: 'implementation', status: 'started', version: 1 }] }) } });
  const unit = status => ({ id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status } });
  let { watches } = plan(s, { units: [unit('working')], now: 0 });
  ({ watches } = plan(s, { units: [unit('idle')], now: 1000, watches }));
  const due = plan(s, { units: [unit('idle')], now: 120000, watches });
  assert.deepEqual(due.cmds.map(c => c.payload.about), [{ workerStop: 'W-1/R1' }]);
});

test('a worker that stops again on the same assignment messages its supervisor again', () => {
  const s = store({ work: { 'W-1': work({ phase: 'implementation', requests: [], assignments: [{ id: 'R1', kind: 'implementation', status: 'started', version: 1 }] }) } });
  const unit = status => ({ id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status } });
  let watches, t = 0, sent = 0;
  for (const status of ['working', 'idle', 'idle', 'working', 'idle', 'idle']) {
    const p = plan(s, { units: [unit(status)], now: t += 70000, watches });
    watches = p.watches;
    for (const c of p.cmds) { s.append(c, { now: 'z', by: 'board' }); sent++; }
  }
  assert.equal(sent, 2);
});

test('a worker blocked for 5 minutes with a started job messages its supervisor once per blocked episode', () => {
  const s = store({ work: { 'W-1': work({ phase: 'implementation', requests: [], assignments: [{ id: 'R1', kind: 'implementation', status: 'started', version: 1 }] }) } });
  const unit = status => ({ id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status } });
  let watches, sent = [];
  for (const [status, t] of [['blocked', 0], ['blocked', 200000], ['blocked', 310000], ['blocked', 600000], ['working', 700000], ['blocked', 800000], ['blocked', 1200000]]) {
    const p = plan(s, { units: [unit(status)], now: t, watches });
    watches = p.watches;
    sent.push(...p.cmds.filter(c => c.payload.about.workerBlocked));
  }
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].payload.to, S1);
});

test('a worker reported working whose pane has not changed for quietMs messages its supervisor once per stretch', () => {
  const s = store({ work: { 'W-1': work({ phase: 'review', requests: [], assignments: [{ id: 'R3', kind: 'review', owner: 'sbx: stream-1', status: 'started', version: 1 }] }) } });
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'working' } };
  const q = quietSince => plan(s, { units: [unit], now: 40 * 60000, quiet: { u1: quietSince } }).cmds.filter(c => c.payload.about.quietWorker);
  assert.deepEqual(q(20 * 60000), [], 'quiet for 20 minutes is not yet stuck');
  const [c] = q(0);
  assert.deepEqual([c.payload.to, c.payload.about], [S1, { quietWorker: 'W-1/R3/0' }]);
  s.append(c, ctx('board'));
  assert.deepEqual(q(0), [], 'told once for this quiet stretch');
});

test('the board lead gets a check-in every 2 hours only when the board changed since the last one, and a daily one regardless', () => {
  const s = store({});
  const at = iso => inboxCommands(s.state, { ...cfg, checkIn: { seat: 'board lead', now: iso } }).cmds.filter(c => c.payload.about.checkIn);
  const [c] = at('2026-11-05T08:10:00.000Z');
  assert.deepEqual([c.payload.to, c.payload.about], ['board lead', { checkIn: '2026-11-05T07' }], 'the first one always goes, keyed by its odd-hour slot');
  assert.match(c.payload.text, /no record or question changed since the last check-in is skipped on purpose/, 'it says a quiet slot is skipped, so a missing one is not filed as lost (W-1374)');
  s.append(c, { now: '2026-11-05T08:10:00.000Z', by: 'board' });
  s.state.work['W-1'] = work({ updatedAt: '2026-11-05T08:30:00.000Z' });
  assert.deepEqual(at('2026-11-05T08:50:00.000Z'), [], 'one per 2-hour slot, even when a record changed');
  delete s.state.work['W-1'];
  assert.equal(inboxCommands(store({}).state, { ...cfg, checkIn: { seat: 'board lead', now: '2026-11-05T00:20:00.000Z' } }).cmds.find(x => x.payload.about.checkIn).payload.about.checkIn, '2026-11-04T23', 'midnight belongs to the 23Z slot');
  assert.deepEqual(at('2026-11-05T11:00:00.000Z'), [], 'nothing changed');
  s.state.work['W-1'] = work({ updatedAt: '2026-11-05T10:30:00.000Z' });
  assert.equal(at('2026-11-05T11:00:00.000Z').length, 1, 'a record changed');
  s.state.work['W-1'] = work({ updatedAt: '2026-11-05T07:00:00.000Z' });
  assert.equal(at('2026-11-06T09:00:00.000Z').length, 1, 'the daily check-in');
});

test('a quiet two-hour slot checks eligible idle work and alerts the lead once per stalled episode', () => {
  const s = store({ work: { 'W-1': work({ phase: 'queued', updatedAt: '2026-11-05T00:30:00Z', requests: [],
    assignments: [{ id: 'R1', kind: 'implementation', status: 'queued', version: 1 }] }) } });
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle' } };
  const dispatch = { plan: [], holds: new Map(), heldWorks: new Set() };
  let watches;
  const run = now => {
    const r = inboxCommands(s.state, { ...cfg, checkIn: { seat: 'board lead', now } }, { units: [unit], now: Date.parse(now), watches, dispatch });
    watches = r.watches;
    for (const c of r.cmds.filter(c => c.payload.about.checkIn || c.payload.about.dispatchStall)) s.append(c, { now, by: 'factory' });
    return r.cmds.filter(c => c.payload.about.dispatchStall);
  };
  assert.deepEqual(run('2026-11-05T01:00:00Z'), []);
  const [alert] = run('2026-11-05T03:00:00Z');
  assert.equal(alert.payload.to, 'board lead');
  assert.deepEqual(alert.payload.about, { dispatchStall: '2026-11-05T03' });
  assert.deepEqual(watches.dispatchHealth.last.stalled.map(s => s.work), ['W-1']);
  assert.equal(watches.dispatchHealth.next, '2026-11-05T05:00:00.000Z');
  s.state.work['W-1'].updatedAt = '2026-11-05T03:15:00Z';
  assert.deepEqual(run('2026-11-05T03:30:00Z'), [], 'the stall notice already woke the lead in this slot');
  assert.deepEqual(run('2026-11-05T05:00:00Z'), [], 'the same idle assignment does not wake the lead again');
  dispatch.holds.set(S1, 'provider is parked');
  assert.deepEqual(run('2026-11-05T07:00:00Z'), []);
  assert.deepEqual([watches.dispatchHealth.last.eligible, watches.dispatchHealth.last.held], [0, 1]);
  dispatch.holds.clear();
  delete s.state.work['W-1'];
  assert.deepEqual(run('2026-11-05T09:00:00Z'), [], 'genuine idle still checks without sending a stall alert');
  assert.deepEqual([watches.dispatchHealth.last.eligible, watches.dispatchHealth.last.held], [0, 0]);
});

test('an already delivered review remains visible to the stall check until it starts', () => {
  const s = store({ work: { 'W-1': work({ phase: 'review', head: 'h1', assignments: [], requests: [{ id: 'R2', type: 'review', head: 'h1' }] }) } });
  const to = { ...cfg, checkIn: { seat: 'board lead', now: '2026-11-05T01:00:00Z' } };
  const session = { units: [{ id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle' } }],
    now: Date.parse(to.checkIn.now), dispatch: { plan: [], holds: new Map(), heldWorks: new Set(), questionWorks: new Set(['W-1']) } };
  s.append({ kind: 'message', payload: { to: S1, work: 'W-1', about: { requests: 'W-1/R2' }, text: 'Review delivered.' } }, { now: to.checkIn.now, by: 'factory' });
  session.watches = inboxCommands(s.state, to, session).watches;
  to.checkIn.now = '2026-11-05T03:00:00Z';
  session.now = Date.parse(to.checkIn.now);
  const [notice] = inboxCommands(s.state, to, session).cmds.filter(c => c.payload.about.dispatchStall);
  assert.match(notice.payload.text, /W-1.*R2 is waiting to start/);
  session.dispatch.heldWorks.add('W-1');
  assert.equal(inboxCommands(s.state, to, session).cmds.some(c => c.payload.about.dispatchStall), false);
});

test('an already notified review awaiting a retune keeps the next queued review from taking its worker', () => {
  const assignment = id => [{ id, kind: 'review', status: 'queued', version: 1 }];
  const s = store({ work: { 'W-1': work({ priority: 1, phase: 'review', assignments: assignment('R1') }),
    'W-2': work({ id: 'W-2', phase: 'review', assignments: assignment('R2') }) } });
  s.append({ kind: 'message', payload: { to: S1, work: 'W-1', about: { idleQueue: 'W-1/R1/v1' }, text: 'Start the queued review.' } }, ctx('factory'));
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle' } };
  const attempts = [];
  const plan = inboxCommands(s.state, { ...cfg, reviewCanStart: d => { attempts.push(d.assignment); return false; } },
    { units: [unit], now: 310000, watches: { idleQueues: { u1: 1 } } });
  assert.deepEqual(attempts, ['R1']);
  assert.equal(plan.cmds.some(c => c.payload.about.idleQueue), false);
  const afterTuning = inboxCommands(s.state, { ...cfg, reviewCanStart: d => { attempts.push(d.assignment); return true; } },
    { units: [unit], now: 315000, watches: { idleQueues: { u1: 1 } } });
  assert.deepEqual(attempts, ['R1', 'R1']);
  assert.equal(afterTuning.cmds.some(c => c.payload.about.idleQueue), false, 'the verified review stays first until it starts');
});

test('the stall timer skips blocked assignments, a review waiting for its model, and later jobs on that stream', () => {
  const other = 'sup: stream-2';
  const blocked = (id, stream, waitingOn, kind) => work({ id, stream, phase: 'fixes', assignments: [{ id: 'R1', kind, status: 'blocked', waitingOn }], requests: [] });
  const queued = (id, stream, kind) => work({ id, stream, phase: 'queued', assignments: [{ id: 'R1', kind, status: 'queued' }], requests: [] });
  const s = store({ work: { 'W-914': blocked('W-914', S1, '#9262', 'implementation'), 'W-1125': queued('W-1125', S1, 'review'),
    'W-1007': blocked('W-1007', other, 'fresh worker session tuned to Codex Sol medium', 'review'),
    ...Object.fromEntries(['W-760', 'W-1039', 'W-1064', 'W-1239'].map(id => [id, queued(id, other, 'review')])) } });
  s.state.work['W-914'].assignments[0].at = '2026-11-04T10:00:00Z';
  s.state.work['W-914'].requests = [{ id: 'R1', type: 'dispatch', at: '2026-11-04T11:00:00Z', ack: { outcome: 'received' } }];
  const seat = (label, id) => ({ id, supervisor: { label, status: 'idle' }, worker: { label: `sbx: ${id}`, status: 'idle' } });
  const dispatch = { plan: [{ id: 'W-1007', to: other, action: 'resume', assignmentId: 'R1', version: 3 }], holds: new Map(), heldWorks: new Set(),
    cleared: new Set(['W-1007/R1']), needsReviewTune: () => true };
  let watches;
  const run = now => {
    const r = inboxCommands(s.state, { ...cfg, supervisors: [S1, other], checkIn: { seat: 'board lead', now } },
      { units: [seat(S1, 'one'), seat(other, 'two')], now: Date.parse(now), watches, dispatch });
    watches = r.watches;
    return r.cmds;
  };
  const before = run('2026-11-05T03:00:00Z');
  assert.equal(before.some(c => c.payload.about.idleQueue?.startsWith('W-914/')), false);
  assert.equal(run('2026-11-05T05:00:00Z').some(c => c.payload.about.dispatchStall), false);
  assert.deepEqual([watches.dispatchHealth.last.eligible, watches.dispatchHealth.last.held], [0, 2]);
  dispatch.needsReviewTune = to => to === other;
  run('2026-11-05T05:15:00Z');
  const [alert] = run('2026-11-05T07:00:00Z').filter(c => c.payload.about.dispatchStall);
  assert.match(alert.payload.text, /W-1125/);
  assert.deepEqual(watches.dispatchHealth.last.stalled.map(s => s.work), ['W-1125']);
  dispatch.needsReviewTune = () => false;
  run('2026-11-05T07:15:00Z');
  run('2026-11-05T09:00:00Z');
  assert.deepEqual(watches.dispatchHealth.last.stalled.map(s => s.work), ['W-1125', 'W-1007'], 'a genuinely cleared resume can itself stall');
  dispatch.plan = [];
  delete s.state.work['W-1007'];
  dispatch.reviewHeads = new Map([[other, { key: 'W-760/R1/v1' }]]);
  dispatch.heldWorks.add('W-760');
  run('2026-11-05T09:15:00Z');
  assert.deepEqual(run('2026-11-05T11:00:00Z').filter(c => c.payload.about.dispatchStall), []);
  assert.deepEqual(watches.dispatchHealth.last.stalled.map(s => s.work), ['W-1125'], 'a later round does not pass the reserved held review');
});

test('a record that lands in intake after intakeSince messages the triage seat once', () => {
  const s = store({ work: { 'W-1': work({ phase: 'intake', requests: [], createdAt: '2026-11-05T09:00:00.000Z' }), 'W-2': work({ id: 'W-2', phase: 'intake', requests: [], createdAt: '2026-11-01T09:00:00.000Z' }) } });
  const c = { ...cfg, triage: { seat: 'board lead', since: '2026-11-05T00:00:00.000Z' } };
  const cmds = inboxCommands(s.state, c).cmds.filter(x => x.payload.about.intake);
  assert.deepEqual(cmds.map(x => [x.payload.to, x.payload.about.intake]), [['board lead', 'W-1']]);
  s.append(cmds[0], ctx('board'));
  assert.deepEqual(inboxCommands(s.state, c).cmds.filter(x => x.payload.about.intake), []);
});

test('a proposed record created after intakeSince also messages the triage seat', () => {
  const s = store({ work: { 'W-1': work({ phase: 'proposed', requests: [], createdAt: '2026-11-05T09:00:00.000Z' }) } });
  const cmds = inboxCommands(s.state, { ...cfg, triage: { seat: 'board lead', since: '2026-11-05T00:00:00.000Z' } }).cmds.filter(x => x.payload.about.intake);
  assert.deepEqual(cmds.map(x => x.payload.about.intake), ['W-1']);
});

test('a draining stream tells its supervisor once per sandbox, and gets no idle-queue wake', () => {
  const s = store({ work: { 'W-1': work({ phase: 'fixes', requests: [], assignments: [{ id: 'R2', kind: 'fixes', status: 'queued', version: 1 }] }) } });
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle', sandbox: 'box-1' } };
  const fleet = now => ({ units: [unit], now, watches: {}, drain: new Map([[S1, 'sbx: stream-1 disk at 95%: recycled after its running job']]) });
  const first = inboxCommands(s.state, cfg, fleet(0)).cmds;
  assert.deepEqual(first.map(c => c.payload.about), [{ recycle: 'sbx: stream-1/box-1' }]);
  s.append(first[0], ctx('board'));
  assert.deepEqual(inboxCommands(s.state, cfg, fleet(10 * 60000)).cmds, [], 'no repeat, and no idle-queue wake while draining');
});

test('a drain lifted without a recycle is withdrawn to its supervisor once, with the disk reading now (W-537)', () => {
  const s = store({ work: { 'W-1': work({ phase: 'fixes', requests: [], assignments: [{ id: 'R2', kind: 'fixes', status: 'queued', version: 1 }] }) } });
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle', sandbox: 'box-1' } };
  const drained = { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map([[S1, 'sbx: stream-1 disk at 75%: recycled after its running job']]) };
  s.append(inboxCommands(s.state, cfg, drained).cmds[0], ctx('board'));
  const lifted = now => ({ units: [unit], now, watches: {}, drainRead: true, drain: new Map(), health: { u1: { diskPct: 0.62 } } });
  const lift = inboxCommands(s.state, cfg, lifted(0)).cmds.filter(c => c.payload.about.drainLifted);
  assert.equal(lift.length, 1);
  assert.equal(lift[0].payload.to, S1);
  assert.match(lift[0].payload.text, /drain.*over.*62%/i);
  s.append(lift[0], ctx('board'));
  assert.deepEqual(inboxCommands(s.state, cfg, lifted(60000)).cmds.filter(c => c.payload.about.drainLifted), [], 'told once');
  assert.deepEqual(inboxCommands(s.state, cfg, { ...lifted(0), drainRead: false }).cmds.filter(c => c.payload.about.drainLifted).length, 0);
});

test('a drain lifted because its recycle is blocked by kept work says so, not that the disk is under the threshold (W-1235: stream-2 at 90%)', () => {
  const s = store({});
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle', sandbox: 'box-1' } };
  s.append(inboxCommands(s.state, cfg, { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map([[S1, 'sbx: stream-1 disk at 90%: recycled after its running job']]) }).cmds[0], ctx('board'));
  const [lift] = inboxCommands(s.state, cfg, { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map(), health: { u1: { diskPct: 0.896 } }, recycleBlocked: new Set([S1]), hardStop: 0.9 }).cmds.filter(c => c.payload.about.drainLifted);
  assert.match(lift.payload.text, /recycle is blocked by work that must be kept.*90% now, under the 90% hard stop/);
  assert.doesNotMatch(lift.payload.text, /recycle threshold/);
});

test('a worker whose supervisor pane is missing mid-restart does not stop the inbox tick', () => {
  const s = store({ work: {} });
  const unit = { id: 'u1', supervisor: null, worker: { label: 'sbx: stream-1', status: 'idle', sandbox: 'box-1' } };
  assert.doesNotThrow(() => inboxCommands(s.state, cfg, { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map() }));
});

test('a drain that ended in a recycle gets no lift notice: the recycled message said it (W-537)', () => {
  const s = store({ work: {} });
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle', sandbox: 'box-1' } };
  s.append(inboxCommands(s.state, cfg, { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map([[S1, 'disk at 80%']]) }).cmds[0], ctx('board'));
  s.append({ kind: 'message', payload: { to: S1, about: { recycled: 'box-1/t' }, text: 'recycled' } }, { now: '2026-10-30T19:05:00.000Z', by: 'factory' });
  assert.deepEqual(inboxCommands(s.state, cfg, { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map() }).cmds.filter(c => c.payload.about.drainLifted), []);
});

test('an idle non-stream seat that owns ready records gets a nudge from the inbox planner', async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const state = { work: { 'W-9': { id: 'W-9', title: 'Fix it', phase: 'ready', stream: 'dev', requests: [] } }, questions: {}, messages: {}, notifications: {} };
  const fleet = now => ({ units: [], others: [{ label: 'dev', status: 'idle' }], now, watches });
  let watches = {};
  let r = inboxCommands(state, { supervisors: [], seats: ['dev'] }, fleet(0)); watches = r.watches;
  r = inboxCommands(state, { supervisors: [], seats: ['dev'] }, fleet(600000));
  assert.deepEqual(r.cmds.map(c => [c.payload.to, c.payload.work]), [['dev', 'W-9']]);
});

test('a started assignment whose owner has no pane is flagged to the board lead once', async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const work = { id: 'W-129', title: 'Trusted review #8434', phase: 'rereview', requests: [], assignments: [{ id: 'R-1', kind: 'review', owner: 'trusted-review-8434', status: 'started', version: 1 }] };
  const state = { work: { 'W-129': work }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: [], seats: ['board lead'], triage: { seat: 'board lead' } };
  const fleet = { units: [], others: [{ label: 'board lead', status: 'working' }], now: 0, watches: {} };
  const r = inboxCommands(state, cfg, fleet);
  const flags = r.cmds.filter(c => c.payload.about?.ghost);
  assert.deepEqual(flags.map(c => [c.payload.to, c.payload.work, c.payload.about.ghost]), [['board lead', 'W-129', 'W-129/R-1/v1']]);
  state.messages['M-1'] = { id: 'M-1', to: 'board lead', about: { ghost: 'W-129/R-1/v1' } };
  assert.equal(inboxCommands(state, cfg, fleet).cmds.filter(c => c.payload.about?.ghost).length, 0, 'once');
  assert.equal(inboxCommands(state, cfg, { ...fleet, others: [...fleet.others, { label: 'trusted-review-8434', status: 'working' }] }).cmds.filter(c => c.payload.about?.ghost).length, 0, 'not while the pane exists');
  delete state.messages['M-1'];
  assert.equal(inboxCommands(state, cfg, { ...fleet, others: [...fleet.others, { label: 'Host / trusted-review-8434', name: 'trusted-review-8434', status: 'working' }] }).cmds.filter(c => c.payload.about?.ghost).length, 0, 'nor while an unlabelled pane runs an agent by that name (M-9584: W-599 R13)');
  delete state.messages['M-1']; work.phase = 'done';
  assert.equal(inboxCommands(state, cfg, fleet).cmds.filter(c => c.payload.about?.ghost).length, 0, 'a finished record is never flagged: it takes no events');
});

test("a worker's own board note reaches its supervisor once, so nobody has to read the worker's pane", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const work = { id: 'W-5', title: 'Fix it', phase: 'implementation', stream: 'sup: s1', requests: [], assignments: [],
    updates: [{ at: 't0', by: 'sup: s1', text: 'Briefed.' }, { at: 't1', by: 'sbx: s1', text: 'Done: PR #9 pushed at abc1234, internal review clean.' }] };
  const state = { work: { 'W-5': work }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: ['sup: s1'], seats: [], workers: { 'sbx: s1': 'sup: s1' } };
  const notes = r => r.cmds.filter(c => c.payload.about?.workerNote);
  const first = notes(inboxCommands(state, cfg));
  assert.deepEqual(first.map(c => [c.payload.to, c.payload.work, c.payload.about.workerNote]), [['sup: s1', 'W-5', 'W-5/1']]);
  assert.match(first[0].payload.text, /PR #9 pushed at abc1234/);
  state.messages['M-1'] = { id: 'M-1', to: 'sup: s1', about: { workerNote: 'W-5/1' } };
  assert.equal(notes(inboxCommands(state, cfg)).length, 0, 'once');
});

test("a worker's note on another stream's record also reaches that record's supervisor (W-288)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const work = { id: 'W-9', title: 'Fix it', phase: 'implementation', stream: 'sup: s2', requests: [], assignments: [], updates: [{ at: 't1', by: 'sbx: s1', text: 'For stream-2: rebase first.' }] };
  const state = { work: { 'W-9': work }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: ['sup: s1', 'sup: s2'], seats: [], workers: { 'sbx: s1': 'sup: s1', 'sbx: s2': 'sup: s2' } };
  const to = inboxCommands(state, cfg).cmds.filter(c => c.payload.about?.workerNote).map(c => c.payload.to).sort();
  assert.deepEqual(to, ['sup: s1', 'sup: s2']);
});

test("a record owned by the board developer reaches its pane when it's filed, and again when someone else adds a note", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const rec = (id, extra = {}) => ({ id, title: `Bug ${id}`, phase: 'ready', stream: 'dev', requests: [], assignments: [], updates: [{ at: '2026-11-06T00:00:00Z', by: 'board lead', text: 'Created.' }], ...extra });
  const state = { work: { 'W-1': rec('W-1'), 'W-2': rec('W-2', { waitingOn: { who: 'Alex' } }), 'W-3': rec('W-3', { phase: 'done' }) }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: [], seats: ['dev'], developer: 'dev', developerSince: '2026-11-05T23:00:00Z' };
  const dev = r => r.cmds.filter(c => c.payload.to === 'dev' && (c.payload.about?.devRecord || c.payload.about?.devNote)).map(c => Object.values(c.payload.about)[0]);
  assert.deepEqual(dev(inboxCommands(state, cfg)), ['W-1'], 'open and unparked only');
  const owned = { ...state, work: { 'W-4': rec('W-4', { stream: undefined, owner: 'dev' }) } };
  assert.deepEqual(dev(inboxCommands(owned, cfg)), ['W-4'], 'owner alone is enough (W-239 was created with an owner and no stream)');
  state.messages['M-1'] = { id: 'M-1', to: 'dev', about: { devRecord: 'W-1' }, at: '2026-11-06T00:01:00Z' };
  state.work['W-1'].updates.push({ at: '2026-11-06T00:00:30Z', by: 'board lead', text: 'Updated owner, stream.' }, { at: '2026-11-06T00:05:00Z', by: 'board lead', text: 'Second instance.' }, { at: '2026-11-06T00:06:00Z', by: 'dev', text: 'mine' });
  assert.deepEqual(dev(inboxCommands(state, cfg)), ['W-1/2'], "someone else's note after the notice; not the record's setup, not the developer's own");
});

test("a worker job with no note from the worker 10 minutes after it started tells the supervisor once (W-218: no board tools in the session)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const job = (id, extra = {}) => ({ id, title: id, phase: 'implementation', stream: 'sup: s1', requests: [], updates: [{ at: '2026-11-06T18:00:00Z', by: 'sup: s1', text: 'Briefed.' }],
    assignments: [{ id: 'R1', kind: 'implementation', status: 'started', owner: 'sup: s1', history: [{ status: 'queued', at: '2026-11-06T18:00:00Z' }] }], ...extra });
  const state = { work: { 'W-1': job('W-1'), 'W-2': job('W-2') }, questions: {}, messages: {}, notifications: {} };
  state.work['W-2'].updates.push({ at: '2026-11-06T18:03:00Z', by: 'sbx: s1', text: 'Started on branch b.' });
  const cfg = { supervisors: ['sup: s1'], seats: [], workers: { 'sbx: s1': 'sup: s1' }, workerSilentSince: '2026-11-06T17:00:00Z' };
  const silent = now => inboxCommands(state, { ...cfg, now }).cmds.filter(c => c.payload.about?.workerSilent).map(c => [c.payload.to, c.payload.about.workerSilent]);
  assert.deepEqual(silent('2026-11-06T18:09:00Z'), [], 'inside the grace');
  assert.deepEqual(silent('2026-11-06T18:11:00Z'), [['sup: s1', 'W-1/R1']]);
  state.messages['M-1'] = { id: 'M-1', to: 'sup: s1', about: { workerSilent: 'W-1/R1' } };
  assert.deepEqual(silent('2026-11-06T18:30:00Z'), [], 'once');
});

test('a host stream request points its supervisor at the host-stream how-to (TB-159)', () => {
  const s = store({ work: { 'W-1': work() } });
  const [c] = inboxCommands(s.state, { ...cfg, hostHowTo: { [S1]: '/x/host-streams.md' } }).cmds;
  assert.match(c.payload.text, /Host stream: spawn this job's worker per \/x\/host-streams\.md/);
});

test('a building record acked "received" with nothing assigned for 15 min nudges its supervisor once to assign or park it (W-263: W-224 R4)', () => {
  const fixes = work({ phase: 'fixes', requests: [{ id: 'R4', type: 'fixes', at: 'x', ack: { outcome: 'received', at: '2026-11-06T23:34:00.000Z' } }] });
  const s = store({ work: { 'W-1': fixes } });
  const held = c => inboxCommands(s.state, { ...cfg, now: c }).cmds.filter(x => x.payload.about?.heldIdle);
  assert.equal(held('2026-11-06T23:40:00.000Z').length, 0, 'not before the grace');
  const [c] = held('2026-11-06T23:50:00.000Z');
  assert.deepEqual([c.payload.to, c.payload.about], [S1, { heldIdle: 'W-1/R4' }]);
  assert.match(c.payload.text, /park it/);
  s.append(c, ctx('board'));
  assert.equal(held('2026-11-06T23:59:00.000Z').length, 0, 'once');
  const assigned = store({ work: { 'W-1': { ...fixes, assignments: [{ id: 'R5', kind: 'fixes', status: 'started' }] } } });
  assert.equal(inboxCommands(assigned.state, { ...cfg, now: '2026-11-06T23:50:00.000Z' }).cmds.filter(x => x.payload.about?.heldIdle).length, 0, 'assigned work is not held idle');
  const parkedRec = store({ work: { 'W-1': { ...fixes, assignments: [{ id: 'R5', kind: 'fixes', status: 'blocked', waitingOn: 'TB-1' }] } } });
  assert.equal(inboxCommands(parkedRec.state, { ...cfg, now: '2026-11-06T23:50:00.000Z' }).cmds.filter(x => x.payload.about?.heldIdle).length, 0, 'parked work already frees the stream');
});

test('an intake notice names an open record citing the same file within 15 lines as a likely duplicate (W-269: W-267/W-258, W-268/W-232)', () => {
  const at = '2026-11-07T00:00:00.000Z';
  const s = store({ work: {
    'W-232': work({ id: 'W-232', phase: 'awaiting_human_approval', objective: 'habtm ids (app/models/company_document.rb:35-37)' }),
    'W-9': work({ id: 'W-9', phase: 'done', objective: 'icims_helpers.rb:97' }),
    'W-270': work({ id: 'W-270', phase: 'ready', kind: 'factory', objective: 'evidence: company_document.rb:35-37' }),
    'W-268': work({ id: 'W-268', phase: 'intake', createdAt: at, requests: [], objective: 'HABTM (company_document.rb:35-37) and controller.rb:116' }),
    'W-269': work({ id: 'W-269', phase: 'intake', createdAt: at, requests: [], objective: 'company_document.rb:90 is unrelated' }),
  } });
  const notes = Object.fromEntries(inboxCommands(s.state, { ...cfg, triage: { seat: 'board lead', since: '2026-11-05T00:00:00.000Z' } }).cmds
    .filter(x => x.payload.about.intake).map(x => [x.payload.about.intake, x.payload.text]));
  assert.match(notes['W-268'], /Likely duplicate of W-232 \(company_document\.rb:35\):/, 'a factory record quoting the lines is not a duplicate');
  assert.doesNotMatch(notes['W-269'], /duplicate/);
});

test("the board's own bookkeeping lines under a worker's name aren't relayed as worker notes", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const updates = ['Updated links.', 'Proposed from W-4.', 'Out-of-scope discovery proposed as separate work: HCP CSV omits a date', 'R2 done: PR #9 at abc1234'].map((text, i) => ({ at: `t${i}`, by: 'sbx: s1', text }));
  const state = { work: { 'W-5': { id: 'W-5', title: 'Fix it', phase: 'implementation', stream: 'sup: s1', requests: [], assignments: [], updates } }, questions: {}, messages: {}, notifications: {} };
  const notes = inboxCommands(state, { supervisors: ['sup: s1'], seats: [], workers: { 'sbx: s1': 'sup: s1' } }).cmds.filter(c => c.payload.about?.workerNote);
  assert.deepEqual(notes.map(c => c.payload.about.workerNote), ['W-5/3']);
});

test('an fyi message is stored already acked, so it never counts as unread or wakes a seat', async () => {
  const { openStore } = await import('../core/store.mjs');
  const s = openStore(':memory:');
  s.append({ kind: 'message', payload: { to: 'sup: s1', about: { restarted: 'x', fyi: true }, text: 'restarted' } }, { now: 't', by: 'board' });
  assert.equal(Object.values(s.state.messages)[0].ackedAt, 't');
});

test('an answer to a supervisor with support queued on its stream says to start the support job first (Alex, 11-09, W-313)', () => {
  const s = store({ work: {
    'W-262': work({ id: 'W-262', phase: 'implementation', requests: [], assignments: [{ id: 'R1', kind: 'implementation', status: 'blocked', owner: 'sbx: s', waitingOn: 'TB-1' }] }),
    'W-301': work({ id: 'W-301', title: 'Carrix | INVESTIGATE', support: true, requests: [], assignments: [{ id: 'R1', kind: 'implementation', status: 'queued', owner: S1 }] }),
  } });
  s.append({ kind: 'ask', payload: { title: 'Which way?', options: [{ key: 'a', text: 'this way' }], work: 'W-262', wwbd: 'none' } }, ctx(S1));
  s.append({ kind: 'answer', target: 'TB-1', payload: { choice: 'a', note: 'go' } }, ctx('local-head'));
  const text = plan(s).cmds.find(c => c.payload.about?.answers).payload.text;
  assert.match(text, /Support first \(Alex, 11-09\): start W-301 R1 before resuming W-262; W-262 resumes after it\./);
});

test('a just-started assignment gets five minutes for its pane to appear before it counts as a ghost (W-417: W-408 R2 flagged 0.6s after start)', async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const start = Date.parse('2026-11-11T18:37:01.648Z');
  const work = { id: 'W-408', title: 'KAI', phase: 'review', requests: [], assignments: [{ id: 'R2', kind: 'review', owner: 'tw-41529214-kai-review', status: 'started', version: 1, at: '2026-11-11T18:37:01.648Z' }] };
  const state = { work: { 'W-408': work }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: [], seats: ['board lead'], triage: { seat: 'board lead' } };
  const ghosts = now => inboxCommands(state, cfg, { units: [], others: [{ label: 'board lead', status: 'working' }], now, watches: {} }).cmds.filter(c => c.payload.about?.ghost).length;
  assert.equal(ghosts(start + 640), 0, 'the pane is still being spawned');
  assert.equal(ghosts(start + 5 * 60000), 1, 'still missing after the grace');
});

test("local-head's note on a record, open or done, reaches the record's owner once (W-416)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const note = { at: '2026-11-11T20:00:00.000Z', by: 'local-head', text: 'Alex: KAI is ADP WFN.' };
  const work = { id: 'W-408', title: 'KAI', phase: 'done', owner: 'sup: host', stream: 'sup: host', requests: [], assignments: [], updates: [{ at: '2026-11-11T17:00:00.000Z', by: 'x', text: 'Created.' }, note] };
  const state = { work: { 'W-408': work }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: ['sup: host'], seats: ['local-head'] };
  const got = inboxCommands(state, cfg, null).cmds.filter(c => c.payload.about?.localHeadNote);
  assert.deepEqual(got.map(c => [c.payload.to, c.payload.work, c.payload.about.localHeadNote]), [['sup: host', 'W-408', 'W-408/1']]);
  assert.match(got[0].payload.text, /local-head .*W-408.*KAI is ADP WFN/);
  state.messages['M-1'] = { id: 'M-1', to: 'sup: host', about: { localHeadNote: 'W-408/1' } };
  assert.equal(inboxCommands(state, cfg, null).cmds.filter(c => c.payload.about?.localHeadNote).length, 0, 'once');
});

test("local-head's note on a record a worker owns reaches its stream's supervisor, not the worker (W-453)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const note = { at: '2026-11-12T18:23:04.000Z', by: 'local-head', text: 'sup: stream-2, post the probe on #8751.' };
  const work = { id: 'W-440', title: 'Globex', phase: 'implementation', owner: 'sbx: stream-2', stream: 'sup: stream-2', requests: [], assignments: [], updates: [{ at: '2026-11-12T01:00:00.000Z', by: 'x', text: 'Created.' }, note] };
  const state = { work: { 'W-440': work }, questions: {}, messages: {}, notifications: {} };
  const got = inboxCommands(state, { supervisors: ['sup: stream-2'], seats: [] }, null).cmds.filter(c => c.payload.about?.localHeadNote);
  assert.deepEqual(got.map(c => c.payload.to), ['sup: stream-2']);
});

test('an assignment restarted after it was blocked gets the same five minutes from its restart, not from when it was first recorded (W-497: W-376 R2)', async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const restart = Date.parse('2026-11-16T17:36:47.656Z');
  const work = { id: 'W-376', title: 'Mutation tester', phase: 'review', requests: [], assignments: [{ id: 'R2', kind: 'review', owner: 'w376-review', status: 'started', version: 3, at: '2026-11-13T23:02:19.412Z',
    history: [{ status: 'queued', at: '2026-11-13T23:02:24.704Z' }, { status: 'blocked', at: '2026-11-16T16:50:00.000Z' }, { status: 'started', at: '2026-11-16T16:57:54.000Z' }, { status: 'blocked', at: '2026-11-16T17:36:47.656Z' }, { status: 'started', at: '2026-11-16T17:38:00.000Z' }] }] };
  const state = { work: { 'W-376': work }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: [], seats: ['board lead'], triage: { seat: 'board lead' } };
  const ghosts = now => inboxCommands(state, cfg, { units: [], others: [{ label: 'board lead', status: 'working' }], now, watches: {} }).cmds.filter(c => c.payload.about?.ghost).length;
  assert.equal(ghosts(restart + 4758), 0, 'M-3057 fired 4.8s after the restart');
  assert.equal(ghosts(restart + 5 * 60000), 1, 'a later progress note keeps the restart time');
});

test('a queued assignment a supervisor starts gets its five minutes from the start, not from when it was queued (W-805: W-725 R4 flagged 2s after start)', async () => {
  const { applyEvent } = await import('../core/work.mjs');
  const { inboxCommands } = await import('../core/inbox.mjs');
  const a = { id: 'R4', kind: 'fixes', owner: 'w725-r4-hotfix', status: 'queued', version: 1, at: '2026-12-04T17:11:44.019Z', history: [] };
  const work = { id: 'W-725', title: 'Chain of command', phase: 'implementation', requests: [], assignments: [a], updates: [] };
  const started = '2026-12-04T17:37:03.778Z';
  const after = applyEvent(work, { type: 'progress', assignmentId: 'R4', expectedVersion: 1, stage: 'started', text: 'spawned' }, { now: started, by: 'sup: host' }).work;
  assert.equal(after.assignments[0].status, 'started');
  const state = { work: { 'W-725': after }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: [], seats: ['factory lead'], triage: { seat: 'factory lead' } };
  const ghosts = ms => inboxCommands(state, cfg, { units: [], others: [{ label: 'factory lead', status: 'working' }], now: Date.parse(started) + ms, watches: {} }).cmds.filter(c => c.payload.about?.ghost).length;
  assert.equal(ghosts(1931), 0, 'M-6524 fired 2s after the start');
  assert.equal(ghosts(5 * 60000), 1, 'still missing after the grace');
});

test('a fixes round the dispatch plan holds in the factory queue is not told to any stream until one is free for it (W-505)', async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const work = { id: 'W-71', title: 'x', phase: 'fixes', head: 'h1', stream: 'sup: stream-1', requests: [{ id: 'R5', type: 'fixes', ack: null, head: 'h1', at: '2026-11-16T20:00:00.000Z' }], assignments: [] };
  const state = { work: { 'W-71': work }, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: ['sup: stream-1', 'sup: stream-2'], seats: [] };
  const told = c => inboxCommands(state, c, null).cmds.filter(x => x.payload.about?.requests === 'W-71/R5').length;
  assert.equal(told({ ...cfg, heldRequests: new Set(['W-71/R5']) }), 0);
  assert.equal(told(cfg), 1);
});

test("a project task's dispatch notice names the project's implementation plan and the task's test plan (projects phase C)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const work = { id: 'W-3', title: 'Import column', phase: 'queued', stream: 'sup: stream-1', requests: [{ id: 'R1', type: 'dispatch', ack: null, at: '2026-11-16T20:00:00.000Z' }], assignments: [] };
  const state = { work: { 'W-3': work }, questions: {}, messages: {}, notifications: {} };
  const note = 'Project 2026-10-position-end-date: build to projects/2026-10-position-end-date/factory/implementation-plan.md';
  const [m] = inboxCommands(state, { supervisors: ['sup: stream-1'], seats: [], projectNotes: { 'W-3': note } }, null).cmds.filter(c => c.payload.about?.requests);
  assert.match(m.payload.text, /build to projects\/2026-10-position-end-date\/factory\/implementation-plan\.md/);
});

test('a crossing after a recycle or a lifted drain is told again, though the recycled sandbox keeps its name (W-551)', () => {
  const s = store({ work: {} });
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'idle', sandbox: 'box-1' } };
  const drained = { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map([[S1, 'disk at 80%']]) };
  const recycleNotices = () => inboxCommands(s.state, cfg, drained).cmds.filter(c => c.payload.about.recycle);
  s.append(recycleNotices()[0], { now: '2026-11-10T00:00:00.000Z', by: 'factory' });
  assert.equal(recycleNotices().length, 0, 'once per crossing');
  s.append({ kind: 'message', payload: { to: S1, about: { recycled: 'box-1/t' }, text: 'recycled' } }, { now: '2026-11-11T00:00:00.000Z', by: 'factory' });
  const again = recycleNotices();
  assert.equal(again.length, 1, 'the next crossing after a recycle');
  s.append(again[0], { now: '2026-11-17T00:00:00.000Z', by: 'factory' });
  s.append({ kind: 'message', payload: { to: S1, about: { drainLifted: 'M-x' }, text: 'lifted' } }, { now: '2026-11-17T01:00:00.000Z', by: 'factory' });
  assert.equal(recycleNotices().length, 1, 'and after a drain lifted without one');
});

test("a hard stop tells the supervisor to park its running job at the next checkpoint, once per crossing (W-550)", () => {
  const s = store({ work: {} });
  const unit = { id: 'u1', supervisor: { label: S1, status: 'idle' }, worker: { label: 'sbx: stream-1', status: 'working', sandbox: 'box-1' } };
  const f = { units: [unit], now: 0, watches: {}, drainRead: true, drain: new Map([[S1, 'disk at 92%']]), stop: new Map([[S1, { work: 'W-9', assignment: 'R3', diskPct: 0.92 }]]) };
  const stops = () => inboxCommands(s.state, cfg, f).cmds.filter(c => c.payload.about.hardStop);
  const [m] = stops();
  assert.deepEqual([m.payload.to, m.payload.work], [S1, 'W-9']);
  assert.match(m.payload.text, /92%.*next checkpoint.*handoff.*waitingOn/s);
  s.append(m, { now: '2026-11-18T00:00:00.000Z', by: 'factory' });
  assert.equal(stops().length, 0);
  s.append({ kind: 'message', payload: { to: S1, about: { recycled: 'box-1/t' }, text: 'recycled' } }, { now: '2026-11-18T01:00:00.000Z', by: 'factory' });
  assert.equal(stops().length, 1, 'told again on the next crossing');
});

test('a week-old message to a seat that is neither configured nor running expires, so it stops waking a seat that is gone (W-578)', async () => {
  const { expiredMessages } = await import('../core/inbox.mjs');
  const s = store({ work: {} }), old = { now: '2026-11-04T18:40:00.000Z', by: 'factory' };
  s.append({ kind: 'message', payload: { to: 'Codex review dispatcher 2026-11-04', text: 'x' } }, old);
  s.append({ kind: 'message', payload: { to: 'sup: s1', text: 'y' } }, old);
  s.append({ kind: 'message', payload: { to: 'pr-1-trusted', text: 'z' } }, { now: '2026-11-19T18:00:00.000Z', by: 'factory' });
  const ids = expiredMessages(s.state, { known: new Set(['sup: s1']), running: new Set(), nowMs: Date.parse('2026-11-19T20:00:00Z') });
  assert.deepEqual(ids.map(id => s.state.messages[id].to), ['Codex review dispatcher 2026-11-04'], 'configured seats and fresh messages are left alone');
  s.append({ kind: 'ack_message', target: ids[0], payload: { outcome: 'expired' } }, { now: '2026-11-19T20:00:00Z', by: 'factory (expired)' });
  assert.equal(s.state.messages[ids[0]].outcome, 'expired');
  assert.throws(() => s.append({ kind: 'ack_message', target: 'M-2', payload: { outcome: 'received' } }, { now: '2026-11-19T20:00:00Z', by: 'factory (expired)' }), /only that seat acks it/, 'the factory only expires, it never acks for a seat');
});

test('a server start tells the factory lead to bring every seat up, once per start (W-638)', async () => {
  const { restartCommands } = await import('../core/inbox.mjs');
  const { openStore } = await import('../core/store.mjs');
  const store = openStore(':memory:', { supervisors: [] }), bootAt = '2026-11-21T00:32:24.000Z';
  const [cmd] = restartCommands(store.state, { lead: 'factory lead', bootAt });
  assert.match(cmd.payload.text, /factory\.mjs up` now, with the Bash sandbox off/, 'herdr is unreachable from the sandbox (W-1385)');
  assert.equal(cmd.payload.to, 'factory lead');
  assert.match(cmd.payload.text, /factory\.mjs up/);
  store.append(cmd, { now: bootAt, by: 'factory (restart)' });
  assert.deepEqual(restartCommands(store.state, { lead: 'factory lead', bootAt }), []);
  assert.equal(restartCommands(store.state, { lead: 'factory lead', bootAt: '2026-11-21T09:00:00.000Z' }).length, 1, 'the next start tells it again');
});

test('a Claude pane outside its permission mode is flagged to the factory lead once per session; plan mode and Codex pass (W-1050)', async () => {
  const { lastPermissionMode } = await import('../fleet/context.mjs');
  const { parseFooter } = await import('../fleet/status.mjs');
  const state = { work: {}, questions: {}, messages: {}, notifications: {} };
  const cfg = { supervisors: [], seats: ['factory lead'], triage: { seat: 'factory lead' } };
  const seat = (over) => ({ label: 'sup: stream-1', status: 'idle', agent: 'claude', session: 's-1', ...over });
  const flags = others => inboxCommands(state, cfg, { units: [], others, now: 0, watches: {} }).cmds.filter(c => c.payload.about?.wrongMode);
  const log = '{"type":"user","permissionMode":"auto"}\n{"type":"user","permissionMode":"default","message":{}}\n';
  const [f] = flags([seat({ permissionMode: lastPermissionMode(log) })]);
  assert.equal(f.payload.to, 'factory lead');
  assert.match(f.payload.text, /"default" permission mode, not "auto"/);
  state.messages['M-1'] = { id: 'M-1', to: 'factory lead', about: f.payload.about };
  assert.equal(flags([seat({ permissionMode: 'default' })]).length, 0, 'once per session');
  assert.equal(flags([seat({ permissionMode: 'default', session: 's-2' })]).length, 1, 'a fresh session in default is flagged again');
  assert.equal(flags([seat({ permissionMode: 'auto' }), seat({ permissionMode: 'plan', label: 'local-head' }), seat({ permissionMode: null, label: 'x' }), { label: 'c', agent: 'codex', status: 'idle' }]).length, 0);
  const sbx = footer => ({ label: 'sbx: stream-2', status: 'idle', agent: 'claude', sandbox: 'box', terminal: 't', ...parseFooter(footer) });
  assert.equal(flags([sbx('❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)')]).length, 0);
  assert.match(flags([sbx('❯ \n  ⏵⏵ auto mode on (shift+tab to cycle)')])[0].payload.text, /sbx: stream-2 runs Claude in "auto" permission mode, not "bypassPermissions"/);
});

test("an answer is delivered with its option's words, and an ack that doubts it goes to local-head once (W-1230: DQ-367 (a) read as keep)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const q = { work: 'W-1', from: 'sup: s1', status: 'answered', options: [{ key: 'a', text: 'Drop the doc from the PR; keep Closes #9475' }, { key: 'c', text: 'Keep the doc as is' }],
    answer: { choice: 'a', note: '', at: '2026-12-14T19:00:00Z' } };
  const state = q => ({ work: { 'W-1': { id: 'W-1', phase: 'implementation' } }, questions: { 'DQ-1': q }, messages: {}, notifications: {} });
  const cfg = { supervisors: ['sup: s1'], seats: ['sup: s1'] };
  const [answer] = inboxCommands(state(q), cfg, null).cmds.filter(m => m.payload.about?.answers);
  assert.match(answer.payload.text, /Answer to DQ-1: \(a\) "Drop the doc from the PR; keep Closes #9475"/);
  const acked = { ...q, answer: { ...q.answer, sentTo: 'sup: s1', ack: { by: 'sup: s1', outcome: 'received', at: '2026-12-14T19:01:00Z', note: 'I read it as "keep"; no change needed. If (a) meant otherwise, say so.' } } };
  const doubts = s => inboxCommands(s, cfg, null).cmds.filter(m => m.payload.about?.answerDoubt);
  const [d] = doubts(state(acked));
  assert.equal(d.payload.to, 'local-head');
  assert.match(d.payload.text, /sup: s1 acked DQ-1 unsure.*Alex chose \(a\) "Drop the doc/);
  const told = { ...state(acked), messages: { 'M-1': { to: 'local-head', about: { answerDoubt: 'DQ-1' } } } };
  assert.equal(doubts(told).length, 0, 'once');
  const plain = { ...acked, answer: { ...acked.answer, ack: { ...acked.answer.ack, note: 'Dropping docs/global-search-review.md now.' } } };
  assert.equal(doubts(state(plain)).length, 0, 'a plain ack is not a doubt');
});

test("a worker pane whose every job is over tells its supervisor once to close it after the handoff; a started or blocked one never (W-1384)", () => {
  const H = 'sup: host', hcfg = { supervisors: [H], seats: [H] };
  const job = (id, status, owner = 'w599-r21-review') => ({ id, kind: 'review', owner, status, at: `2026-12-2${id.slice(1, 2)}T00:00:00Z`, version: 1 });
  const state = { work: { 'W-599': { id: 'W-599', title: 'x', phase: 'review', stream: H, requests: [], assignments: [job('R1', 'superseded'), job('R2', 'done')] } }, questions: {}, messages: {}, notifications: {} };
  const pane = (status = 'idle', label = 'w599-r21-review') => ({ units: [], others: [{ label, status, session: 's1', workspace: 'Host' }], now: 0, watches: {} });
  const told = f => inboxCommands(state, hcfg, f).cmds.filter(c => c.payload.about?.finishedPane);
  const [m] = told(pane());
  assert.deepEqual([m.payload.to, m.payload.work, m.payload.about.finishedPane], [H, 'W-599', 'w599-r21-review/s1']);
  assert.match(m.payload.text, /W-599 R2, is done.*handoff is recorded.*patch or a pushed branch.*close its pane.*Keep its worktree/);
  state.messages['M-1'] = { id: 'M-1', to: H, about: { finishedPane: 'w599-r21-review/s1' } };
  assert.equal(told(pane()).length, 0, 'once per pane');
  delete state.messages['M-1'];
  assert.equal(told(pane('working')).length, 0, 'not while the pane works');
  assert.equal(told(pane('idle', 'w600-other')).length, 0, 'not a pane that owns no job');
  assert.equal(told({ ...pane(), others: [{ label: 'w599-r21-review', status: 'idle', workspace: 'Terminals' }] }).length, 0, "never in Alex's Terminals");
  for (const s of ['started', 'blocked', 'queued']) {
    state.work['W-599'].assignments[1].status = s;
    assert.equal(told(pane()).length, 0, `not while a job is ${s}`);
  }
});

test('a request for a record with its own model or effort tells the supervisor the factory already tuned the worker (W-1602: stream-2 waited on "Opus/high" for W-1553)', () => {
  const rec = x => ({ id: 'W-1', title: 'x', phase: 'queued', stream: S1, owner: S1, createdAt: '2027-01-01T00:00:00Z', requests: [{ id: 'R1', type: 'dispatch', ack: null }], ...x });
  const text = r => inboxCommands({ work: { 'W-1': r }, questions: {}, messages: {}, notifications: {} }, { supervisors: [S1], seats: [] }, null).cmds[0].payload.text;
  assert.match(text(rec({ model: 'opus', effort: 'high' })), /a Codex worker runs the effort and ignores the model\. Start each round on your worker as it is; never wait for a retune\./);
  assert.doesNotMatch(text(rec({})), /retune/, 'a record on the stream defaults has nothing to say');
});
