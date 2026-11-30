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
