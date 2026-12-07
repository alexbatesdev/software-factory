import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, derivedCtx } from '../core/store.mjs';
import { autoDispatchPlan } from '../core/dispatch.mjs';

// W-882: a Codex worker's vendor safety stop is rerouted, never waited out (Alex's W-880 grant: rerouting needs no ask).
const S1 = 'sup: stream-1', S2 = 'sup: stream-2', S3 = 'sup: stream-3';
const cfg = { supervisors: { [S1]: { worker: 'sbx: stream-1' }, [S2]: { worker: 'sbx: stream-2', agent: 'codex' }, [S3]: { worker: 'sbx: stream-3' } } };
const job = { id: 'R1', kind: 'implementation', owner: 'sbx: stream-2', status: 'blocked', version: 2, waitingOn: 'Worker vendor safety stop during review' };
const w = (id, over = {}) => ({ id, title: 'x', phase: 'implementation', priority: 3, owner: S2, stream: S2, streamPin: null, openQuestions: 0, openDeps: [], externalDeps: [], requests: [], links: {},
  assignments: [job], parked: [{ assignmentId: 'R1', version: 2, waitingOn: job.waitingOn, owner: job.owner, safety: true, why: 'a vendor safety stop, so it moves to a Claude stream', cleared: true }], ...over });
const busyOn = (id, s) => ({ id, title: 'b', phase: 'implementation', priority: 3, owner: s, stream: s, streamPin: { by: 'test' }, openQuestions: 0, openDeps: [], externalDeps: [], requests: [], links: {},
  assignments: [{ id: 'R1', kind: 'implementation', status: 'started', owner: cfg.supervisors[s].worker }] });
const plan = works => Object.fromEntries(autoDispatchPlan(works, cfg).map(p => [p.id, p]));

test('a job parked on a vendor safety stop counts as cleared, whatever else its text says', () => {
  const store = openStore(':memory:', { supervisors: [S2] });
  store.append({ kind: 'create', payload: { title: 'x' } }, { now: 'n', by: 'test' });
  store.state.work['W-1'].assignments = [{ ...job, history: [{ status: 'started', at: 'n' }] }];
  const [p] = derivedCtx(store.state, 'W-1').parked;
  assert.deepEqual([p.cleared, p.safety, p.owner], [true, true, 'sbx: stream-2']);
  store.state.work['W-1'].assignments[0].waitingOn = 'local-head routing';
  assert.equal(derivedCtx(store.state, 'W-1').parked[0].cleared, false, 'other text blockers still wait');
});

test('a safety stop on a Codex stream resumes on a free Claude stream, even when pinned to the Codex one', () => {
  const p = plan([w('W-1', { streamPin: { by: 'test' } })])['W-1'];
  assert.deepEqual([p.action, p.to, p.from, p.owner], ['resume', S1, S2, 'sbx: stream-1']);
  assert.match(p.reason, /vendor safety stop/);
  assert.doesNotMatch(p.reason, /busy/);
});

test('a record already moved to a Claude stream resumes there, and the new worker is named as the job\'s owner', () => {
  const p = plan([w('W-1', { owner: S3, stream: S3, streamPin: { by: 'local-head' } })])['W-1'];
  assert.deepEqual([p.action, p.to, p.from, p.owner], ['resume', S3, undefined, 'sbx: stream-3']);
});

test('with every Claude stream busy, the safety-stopped job waits for one and never resumes on Codex', () => {
  const p = plan([busyOn('W-8', S1), busyOn('W-9', S3), w('W-1')])['W-1'];
  assert.equal(p.action, null);
  assert.match(p.reason, /every Claude stream is busy/);
});
