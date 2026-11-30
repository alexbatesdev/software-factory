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
