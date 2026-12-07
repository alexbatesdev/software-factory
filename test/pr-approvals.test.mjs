import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';

const S1 = 'sup: stream-1', T = '2026-11-09T20:00:00.000Z';
const config = { roles: { 'board lead': 'factory-lead' }, routing: { supervisors: { [S1]: {} } } };

async function serve(T2 = T) {
  const store = openStore(':memory:', { supervisors: [S1] });
  const ctx = { now: T, by: 'test' };
  for (const title of ['Another create action takes over a company', 'A second unasked fix']) {
    const id = store.append({ kind: 'create', payload: { title, kind: 'build', source: { type: 'manual' }, proposedFrom: 'W-9', stream: S1 } }, ctx).id;
    store.append({ kind: 'event', target: id, payload: { type: 'transition', to: 'ready' } }, ctx);
  }
  const server = http.createServer(createApi({ store, config, now: () => T2 }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, seat) => { const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1', ...(seat ? { 'x-seat': seat } : {}) }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  return { store, post, board: async () => (await fetch(`${base}/api/board`)).json(), close: () => server.close() };
}

test('a new PR nobody asked for is Alex\'s click on the dashboard: listed, unassignable until approved, declined by withdrawing it (Alex, 11-09)', async () => {
  const f = await serve();
  try {
    assert.deepEqual((await f.board()).newPrs.map(p => p.id), ['W-1', 'W-2']);
    assert.equal(Object.keys(f.store.state.questions).length, 0, 'not a TB question');
    const [code, body] = await f.post('/api/actions', { action: 'assign', args: { work: 'W-1', assignmentId: 'R1', kind: 'implementation', status: 'started', owner: S1 } }, S1);
    assert.equal(code, 409); assert.match(body.error, /Alex's go/);
    assert.equal((await f.post('/api/pr-approvals', { ids: ['W-1'], decision: 'approve' }))[0], 200);
    assert.equal(f.store.state.work['W-1'].prApproval.by, 'Alex (dashboard)');
    await f.post('/api/pr-approvals', { ids: ['W-2'], decision: 'decline' });
    assert.equal(f.store.state.work['W-2'].phase, 'cancelled');
    assert.deepEqual((await f.board()).newPrs, []);
  } finally { f.close(); }
});

test('support work glows everywhere it shows: its card, questions, threads and new PRs, and records filed from it inherit it', async () => {
  const { supportOf } = await import('../core/store.mjs');
  const store = openStore(':memory:', { supervisors: [S1] }), c = { now: T, by: 'test' };
  store.append({ kind: 'observe_source', payload: { id: 'tw-5', kind: 'task', ref: '5', title: 'Carrix | INVESTIGATE', url: 'u', description: 'd', support: true } }, c);
  store.append({ kind: 'event', target: 'W-1', payload: { type: 'discovery', text: 'A find while investigating', objective: 'x' } }, c);
  const kid = Object.values(store.state.work).find(w => w.proposedFrom === 'W-1');
  assert.deepEqual([supportOf(store.state, 'W-1'), supportOf(store.state, kid.id)], [true, true]);
  store.append({ kind: 'create', payload: { title: 'Ordinary' } }, c);
  assert.equal(supportOf(store.state, 'W-3'), false);
  store.append({ kind: 'ask', payload: { title: 'Which customer?', options: [], work: 'W-1', wwbd: 'none' } }, { ...c, by: S1 });
  const server = http.createServer(createApi({ store, config, now: () => T }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  try {
    const b = await (await fetch(`http://127.0.0.1:${server.address().port}/api/board`)).json();
    assert.equal(b.cards.find(x => x.id === 'W-1').support, true);
    assert.equal(b.cards.find(x => x.id === 'W-3').support, false);
    assert.equal(b.questions[0].support, true);
  } finally { server.close(); }
});

test("a record can't be marked ready into New PRs without its breakdown, and the panel shows it", async () => {
  const store = openStore(':memory:', { supervisors: [S1] }), c = { now: T, by: 'test' };
  store.append({ kind: 'create', payload: { title: 'Unasked fix', kind: 'build', source: { type: 'manual' } } }, c);
  const cfg = { ...config, roles: { 'board lead': 'factory-lead' } };
  const server = http.createServer(createApi({ store, config: cfg, now: () => T }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const triage = async args => { const r = await fetch(`${base}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1', 'x-seat': 'board lead' }, body: JSON.stringify({ action: 'triage', args: { work: 'W-1', bucket: 'ready', model: 'default', effort: 'default', note: 'rule and evidence', ...args } }) }); return [r.status, await r.json()]; };
  try {
    const [code, body] = await triage({});
    assert.equal(code, 409); assert.match(body.error, /proposal/);
    const proposal = { prompted: 'p', addresses: 'a', whyThisFix: 'w', since: 's', customerImpact: 'none', duplicateSearch: 'none found' };
    assert.equal((await triage({ proposal }))[0], 200);
    const b = await (await fetch(`${base}/api/board`)).json();
    assert.deepEqual(b.newPrs[0].proposal, { ...proposal, by: 'board lead', at: T });
  } finally { server.close(); }
});

test("a fix found while investigating a support task is part of it: no New-PR approval, assignable, dispatched (Alex, 11-09, W-329: W-314 from W-301)", async () => {
  const f = await serve();
  try {
    const ctx = { now: T, by: 'test' };
    const sup = f.store.append({ kind: 'create', payload: { title: 'Carrix | INVESTIGATE', kind: 'build', source: { type: 'teamwork', key: 'tw-1' }, stream: S1 } }, ctx).id;
    f.store.state.work[sup].support = true;
    const fix = f.store.append({ kind: 'create', payload: { title: 'Terminating a worker leaves them seated', kind: 'build', source: { type: 'manual' }, proposedFrom: sup, stream: S1 } }, ctx).id;
    f.store.append({ kind: 'event', target: fix, payload: { type: 'transition', to: 'ready' } }, ctx);
    const b = await f.board();
    assert.ok(!b.newPrs.some(p => p.id === fix), 'not in New PRs');
    assert.equal(b.cards.find(c => c.id === fix).approval, null, 'no approval note on its card');
    assert.ok(b.newPrs.some(p => p.id === 'W-1'), 'genuinely extra work still waits');
    const [, body] = await f.post('/api/actions', { action: 'assign', args: { work: fix, assignmentId: 'R1', kind: 'implementation', status: 'started', owner: S1 } }, S1);
    assert.doesNotMatch(body.error || '', /Alex's go|new PR/, 'the new-PR gate does not refuse it');
  } finally { f.close(); }
});

test("work that carries out Alex's own answer was asked for: no New-PR approval; triage carriesOut links an answer filed on another record (W-333)", async () => {
  const f = await serve();
  try {
    f.store.state.questions['TB-176'] = { status: 'answered', work: 'W-1', title: 'Which check?' };
    f.store.state.questions['TB-189'] = { status: 'answered', work: 'W-9', title: 'Lock state?' };
    f.store.state.questions['TB-190'] = { status: 'open', work: 'W-9', title: 'Still open' };
    assert.deepEqual((await f.board()).newPrs.map(p => p.id), ['W-2'], 'W-1 carries out TB-176, answered on it');
    const triage = args => f.post('/api/actions', { action: 'triage', args: { work: 'W-2', bucket: 'ready', model: 'default', effort: 'default', note: 'n', ...args } }, 'board lead');
    assert.equal((await triage({ carriesOut: 'TB-190' }))[0], 409, 'only an answered question counts');
    assert.equal((await triage({ carriesOut: 'TB-189' }))[0], 200);
    assert.deepEqual((await f.board()).newPrs.map(p => p.id), [], 'W-2 carries out TB-189');
  } finally { f.close(); }
});

test("triage support: true marks a support record that didn't come through the Teamwork poller, so it skips New PRs and dispatches (W-353: W-352 ACME)", async () => {
  const f = await serve();
  try {
    const triage = args => f.post('/api/actions', { action: 'triage', args: { work: 'W-1', bucket: 'ready', model: 'default', effort: 'default', note: 'ACME support INVESTIGATE', ...args } }, 'board lead');
    assert.equal((await triage({ support: true }))[0], 200);
    assert.equal(f.store.state.work['W-1'].support, true);
    const b = await f.board();
    assert.ok(!b.newPrs.some(p => p.id === 'W-1'));
    assert.equal(b.cards.find(c => c.id === 'W-1').section, 'support');
  } finally { f.close(); }
});

test('a record created for a Teamwork task a closed support record carried is support work too (W-405: W-404 reopened W-304)', () => {
  const store = openStore(':memory:', { supervisors: [S1] }), ctx = { now: '2026-11-11T17:00:00.000Z', by: 'test' };
  const url = 'https://acme.teamwork.com/app/tasks/41517610';
  store.append({ kind: 'observe_source', payload: { kind: 'task', id: 'tw-41517610', title: 'Globex | INVESTIGATE', url, support: true } }, ctx);
  const old = Object.values(store.state.work)[0];
  assert.equal(old.support, true);
  store.append({ kind: 'event', target: old.id, payload: { type: 'resolve', note: 'closed no change on a wrong verdict' } }, ctx);
  assert.ok(['done', 'cancelled'].includes(store.state.work[old.id].phase));
  const { id } = store.append({ kind: 'create', payload: { title: 'Globex (reopened)', kind: 'build', links: { source: url } } }, ctx);
  assert.equal(store.state.work[id].support, true);
  const { id: other } = store.append({ kind: 'create', payload: { title: 'Unrelated', kind: 'build', links: { source: 'https://acme.teamwork.com/app/tasks/5' } } }, ctx);
  assert.ok(!store.state.work[other].support);
});

test("Alex's note on a New PR decision is saved verbatim on the record and reaches whoever acts on it (W-423)", async () => {
  const f = await serve('2026-11-11T22:30:00.000Z');
  try {
    const note = 'reproduce all of these first, then one PR for the ones that reproduce';
    assert.equal((await f.post('/api/pr-approvals', { ids: ['W-1'], decision: 'approve', note }))[0], 200);
    const w = f.store.state.work['W-1'];
    assert.ok(w.updates.some(u => u.by === 'Alex (dashboard)' && u.text.includes(note)));
    await f.post('/api/pr-approvals', { ids: ['W-2'], decision: 'decline', note: 'covered by W-9' });
    assert.match(f.store.state.work['W-2'].completion.withdrawn, /covered by W-9/);
    const { inboxCommands } = await import('../core/inbox.mjs');
    const sent = inboxCommands(f.store.state, { supervisors: [S1], seats: [] }, null).cmds.filter(c => c.payload.about?.localHeadNote);
    assert.ok(sent.some(c => c.payload.to === 'factory lead' && c.payload.work === 'W-1' && c.payload.text.includes(note)), 'with no owner yet, the board lead (who triages it) hears the instruction');
  } finally { f.close(); }
});

test("a record made from Alex's own request skips New PRs when it carries his words (W-423: W-406, W-422)", async () => {
  const f = await serve();
  try {
    const [code] = await f.post('/api/actions', { action: 'triage', args: { work: 'W-1', bucket: 'ready', model: 'default', effort: 'default', note: 'n', alexAsked: 'Alex, 11-11: "could we make a small task to…"' } }, 'board lead');
    assert.equal(code, 200);
    assert.ok(!(await f.board()).newPrs.some(p => p.id === 'W-1'));
    assert.notEqual((await f.post('/api/actions', { action: 'triage', args: { work: 'W-2', bucket: 'ready', model: 'default', effort: 'default', note: 'n', alexAsked: '  ' } }, 'board lead'))[0], 200, 'it needs his words');
  } finally { f.close(); }
});

test('every approval card offers a note next to Approve and Decline', () => {
  const page = readFileSync(new URL('../views/index.html', import.meta.url), 'utf8');
  for (const fn of ['decidePrs', 'decideTasks', 'decideAws', 'resolveThreads']) assert.match(page, new RegExp(`async function ${fn}\\(ids, [^)]*note`), fn);
});

test("local-head marks a record it creates from Alex's words as asked for, so it never reaches New PRs (W-424: W-406)", async () => {
  const f = await serve();
  const cfg2 = { roles: { 'local-head': 'local-head' } };
  try {
    const { commandsFor } = await import('../core/actions.mjs');
    f.store.appendAll(commandsFor('create', { title: 'Report unclassified send failures to Sentry', kind: 'build', alexAsked: 'Alex, 11-11: "could we make a small task…"', by: 'local-head' }), { now: T, by: 'local-head' });
    const id = Object.keys(f.store.state.work).at(-1);
    f.store.append({ kind: 'event', target: id, payload: { type: 'transition', to: 'ready' } }, { now: T, by: 'test' });
    assert.ok(f.store.state.work[id].alexAsked);
    assert.ok(!(await f.board()).newPrs.some(p => p.id === id));
    assert.throws(() => commandsFor('create', { title: 'x', alexAsked: ' ' }), /alexAsked/);
  } finally { f.close(); }
});

test("local-head approves a New PR only on Alex's quoted word, and the record says it was Alex, via local-head (W-425)", async () => {
  const f = await serve();
  try {
    const { refusal } = await import('../core/capabilities.mjs');
    assert.equal(refusal('local-head', 'approve_pr', { work: 'W-1', decision: 'approve', quote: 'Approve all of the bugs from sentry' }), null);
    assert.match(refusal('local-head', 'approve_pr', { work: 'W-1', decision: 'approve' }) || '', /quote/);
    for (const role of ['factory-lead', 'stream-supervisor', 'questions-router']) assert.ok(refusal(role, 'approve_pr', { work: 'W-1', decision: 'approve', quote: 'x' }), role);
    const { commandsFor } = await import('../core/actions.mjs');
    f.store.appendAll(commandsFor('approve_pr', { work: 'W-1', decision: 'approve', quote: 'Approve all of the bugs from sentry', note: 'one PR each' }), { now: T, by: 'local-head' });
    const w = f.store.state.work['W-1'];
    assert.ok(w.prApproval);
    assert.ok(w.updates.some(u => /Alex approved \(via local-head\): "Approve all of the bugs from sentry"/.test(u.text) && /one PR each/.test(u.text)));
    assert.ok(!(await f.board()).newPrs.some(p => p.id === 'W-1'));
    f.store.appendAll(commandsFor('approve_pr', { work: 'W-2', decision: 'decline', quote: 'no, skip that one' }), { now: T, by: 'local-head' });
    assert.match(f.store.state.work['W-2'].completion.withdrawn, /Alex declined \(via local-head\): "no, skip that one"/);
  } finally { f.close(); }
});

test('a record whose source is not a Teamwork task never inherits support from another such record (W-715: W-708 from W-398)', async () => {
  const store = openStore(':memory:', { supervisors: [S1] }), ctx = { now: '2026-12-01T17:34:00.000Z', by: 'test' };
  const { id: hotfix } = store.append({ kind: 'create', payload: { title: 'Hotfix #8724', kind: 'build', links: { source: 'https://github.com/acme/app/pull/8724' } } }, ctx);
  store.append({ kind: 'update', target: hotfix, payload: { support: true } }, ctx);
  const { id } = store.append({ kind: 'create', payload: { title: 'Build the #8245 restructure per D-14', kind: 'build', links: { source: 'W-697' } } }, ctx);
  assert.ok(!store.state.work[id].support);
  const { commandsFor } = await import('../core/actions.mjs');
  assert.throws(() => commandsFor('triage', { work: hotfix, bucket: 'ready', model: 'default', effort: 'default', note: 'n', support: false }), /quote/);
  store.appendAll(commandsFor('triage', { work: hotfix, bucket: 'ready', model: 'default', effort: 'default', note: 'not support', support: false, quote: 'Alex 12-01 18:16Z: "708 should not be considered a support task"' }), ctx);
  assert.equal(store.state.work[hotfix].support, false);
});

test('a record Alex says is not support stops inheriting it from the support record it was filed from, and so do records filed from it (W-719: W-693 from W-675)', async () => {
  const { supportOf } = await import('../core/store.mjs');
  const { commandsFor } = await import('../core/actions.mjs');
  const store = openStore(':memory:', { supervisors: [S1] }), c = { now: T, by: 'test' };
  store.append({ kind: 'observe_source', payload: { id: 'tw-5', kind: 'task', ref: '5', title: 'Trillium | TASK', url: 'u', description: 'd', support: true } }, c);
  store.append({ kind: 'event', target: 'W-1', payload: { type: 'discovery', text: 'Sandbox kit fails on sbx 0.51', objective: 'x' } }, c);
  const kit = Object.values(store.state.work).find(w => w.proposedFrom === 'W-1').id;
  store.append({ kind: 'event', target: kit, payload: { type: 'discovery', text: 'Rebuild the kit as v3', objective: 'x' } }, c);
  const rebuild = Object.values(store.state.work).find(w => w.proposedFrom === kit).id;
  assert.equal(supportOf(store.state, rebuild), true);
  store.appendAll(commandsFor('triage', { work: kit, bucket: 'ready', model: 'default', effort: 'default', note: 'tooling', support: false, quote: 'the kit rebuild is not support' }), c);
  assert.deepEqual([supportOf(store.state, 'W-1'), supportOf(store.state, kit), supportOf(store.state, rebuild)], [true, false, false]);
});
