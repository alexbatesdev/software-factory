import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../core/store.mjs';
import { commandsFor } from '../core/actions.mjs';

test('a parked job resumed on a fresh worker names that worker, so its reports and stop notices find it (W-679)', () => {
  const store = openStore(':memory:', { supervisors: ['sup: host'] });
  const run = (action, args) => { for (const c of commandsFor(action, args)) store.append(c, { now: '2026-11-30T18:00:00.000Z', by: 'sup: host' }); };
  run('create', { title: 'Merge main into #8', by: 'sup: host' });
  run('assign', { work: 'W-1', assignmentId: 'R8', kind: 'fixes', status: 'started', owner: 'w599-r8-merge', evidence: 'brief' });
  run('progress', { work: 'W-1', assignmentId: 'R8', stage: 'blocked', waitingOn: 'TB-279', expectedVersion: 1 });
  run('progress', { work: 'W-1', assignmentId: 'R8', stage: 'started', expectedVersion: 2, owner: 'w599-r8b-merge', text: 'resumed on a fresh worker' });
  const w = store.state.work['W-1'], a = w.assignments.find(x => x.id === 'R8');
  assert.equal(a.owner, 'w599-r8b-merge');
  assert.equal(w.owner, 'w599-r8b-merge');
  assert.match(w.updates.map(u => u.text).join('\n'), /R8 started by w599-r8b-merge/);
  assert.throws(() => run('progress', { work: 'W-1', assignmentId: 'R8', stage: 'blocked', waitingOn: 'TB-1', owner: 'someone', expectedVersion: 3 }), /stage started or working/);
});

test('a supervisor names the fresh worker through the factory API when it resumes a parked job (W-679)', async () => {
  const http = await import('node:http'), { createApi } = await import('../core/api.mjs');
  const S = 'sup: host', NOW = '2026-11-30T18:00:00.000Z', store = openStore(':memory:', { supervisors: [S] });
  const server = http.createServer(createApi({ store, config: { roles: { 'local-head': 'local-head' }, routing: { supervisors: { [S]: {} } } }, now: () => NOW }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const act = async (action, args) => (await fetch(`http://127.0.0.1:${server.address().port}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': S, 'x-factory': '1' }, body: JSON.stringify({ action, args }) })).status;
  try {
    for (const c of commandsFor('create', { title: 'Merge main into #8', by: S })) store.append(c, { now: NOW, by: S });
    store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: 'https://github.com/builtforteams/built-rails/pull/8' } } }, { now: NOW, by: 'test' });
    assert.equal(await act('assign', { work: 'W-1', assignmentId: 'R8', kind: 'fixes', status: 'started', owner: 'w599-r8-merge', evidence: 'brief' }), 200);
    assert.equal(await act('progress', { work: 'W-1', assignmentId: 'R8', stage: 'blocked', waitingOn: 'TB-279', expectedVersion: 1 }), 200);
    assert.equal(await act('progress', { work: 'W-1', assignmentId: 'R8', stage: 'started', expectedVersion: 2, owner: 'w599-r8b-merge' }), 200);
    assert.equal(store.state.work['W-1'].assignments[0].owner, 'w599-r8b-merge');
  } finally { server.close(); }
});

test("a supervisor can't start or report a live round another stream holds unless the factory routed the record to it (W-721: W-675 R6 queued on stream-2, started by stream-1)", async () => {
  const http = await import('node:http'), { createApi } = await import('../core/api.mjs');
  const S1 = 'sup: stream-1', S2 = 'sup: stream-2', NOW = '2026-12-01T21:30:00.000Z', store = openStore(':memory:', { supervisors: [S1, S2] });
  const server = http.createServer(createApi({ store, config: { routing: { supervisors: { [S1]: { worker: 'sbx: stream-1' }, [S2]: { worker: 'sbx: stream-2' } } } }, now: () => NOW }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const act = async (seat, action, args) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': seat, 'x-factory': '1' }, body: JSON.stringify({ action, args }) }); return [r.status, (await r.json()).error]; };
  try {
    for (const c of commandsFor('create', { title: 'Trillium share link', by: S2 })) store.append(c, { now: NOW, by: S2 });
    store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: 'https://github.com/builtforteams/built-rails/pull/9176' } } }, { now: NOW, by: 'test' });
    assert.deepEqual(await act(S2, "assign", { work: "W-1", assignmentId: "R6", kind: "fixes", status: "queued", owner: "sbx: stream-2", evidence: "brief" }), [200, undefined]);
    const [code, error] = await act(S1, 'progress', { work: 'W-1', assignmentId: 'R6', stage: 'started', expectedVersion: 1, owner: 'sbx: stream-1' });
    assert.equal(code, 409);
    assert.match(error, /sup: stream-2's round/);
    assert.equal((await act(S2, 'progress', { work: 'W-1', assignmentId: 'R6', stage: 'started', expectedVersion: 1 }))[0], 200);
    assert.equal(store.state.work['W-1'].assignments.find(a => a.id === 'R6').owner, 'sbx: stream-2');
    store.append({ kind: 'update', target: 'W-1', payload: { stream: S1 } }, { now: NOW, by: 'factory (auto-dispatch)' });
    assert.deepEqual(await act(S1, 'progress', { work: 'W-1', assignmentId: 'R6', stage: 'working', expectedVersion: 2, owner: 'sbx: stream-1' }), [200, undefined], 'a round the factory routed to this stream');
  } finally { server.close(); }
});

test('a job factory lead queued and the host supervisor handed to its worker keeps the next round on the host stream (W-911: W-106 R2)', async () => {
  const { autoDispatchPlan } = await import('../core/dispatch.mjs');
  const store = openStore(':memory:', { supervisors: ['sup: host'] });
  const as = by => (action, args) => { for (const c of commandsFor(action, args)) store.append(c, { now: '2026-12-08T20:30:00.000Z', by }); };
  as('local-head')('create', { title: 'Merge main into #72', by: 'local-head' });
  as('local-head')('set_owner', { work: 'W-1', owner: 'sup: host', pin: true });
  as('factory lead')('assign', { work: 'W-1', assignmentId: 'R1', kind: 'fixes', status: 'queued', evidence: 'Alex asked' });
  as('sup: host')('progress', { work: 'W-1', assignmentId: 'R1', stage: 'started', expectedVersion: 1, owner: 'w106-r1-conflict' });
  as('sup: host')('done', { work: 'W-1', assignmentId: 'R1', head: 'a'.repeat(40), expectedVersion: 2 });
  assert.equal(store.state.work['W-1'].owner, 'w106-r1-conflict');
  const place = autoDispatchPlan(Object.values(store.state.work), { supervisors: { 'sup: host': {} } }).find(p => p.id === 'W-1');
  assert.equal(place?.request, 'W-1/R1');
  assert.doesNotMatch(place.reason || '', /not a stream/);
});
