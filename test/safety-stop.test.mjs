import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, derivedCtx } from '../core/store.mjs';
import { autoDispatchPlan } from '../core/dispatch.mjs';

test('a safety stop or denial stays parked across recycle notices and idle streams', () => {
  const stream = 'sup: stream-1';
  const store = openStore(':memory:', { supervisors: [stream] });
  store.append({ kind: 'create', payload: { title: 'x' } }, { now: 'n', by: 'test' });
  const w = store.state.work['W-1'];
  Object.assign(w, { stream, owner: stream, phase: 'implementation' });
  store.state.messages['M-1'] = { to: stream, about: { recycled: 'box' }, at: 't' };
  for (const waitingOn of ['vendor safety stop', 'recycle permission denied', 'vendor safety stop after recycle', 'waiting for approval to recycle', 'recycle permission refused']) {
    w.assignments = [{ id: 'R1', status: 'blocked', waitingOn, owner: 'sbx: stream-1', history: [{ status: 'blocked', at: 'n' }] }];
    const { parked } = derivedCtx(store.state, w.id);
    assert.equal(parked[0].cleared, false);
    assert.ok(!autoDispatchPlan([{ ...w, parked }], { supervisors: { [stream]: {}, 'sup: other': {} } }).some(p => p.action));
  }
});
