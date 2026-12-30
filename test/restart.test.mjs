import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { restartGate, restartCarried, restartDoneCommands, restartHolds } from '../core/restart.mjs';

// Alex 12-08: agents queue a factory restart; the factory runs it at its next quiet moment.
const T = '2026-12-08T22:00:00.000Z', ms = Date.parse(T), SUP = 'sup: stream-1';
const queued = (by = 'factory-developer') => { const s = openStore(':memory:', { supervisors: [SUP] }); s.append({ kind: 'restart_request', payload: { reason: 'caf01b3 for W-910' } }, { now: T, by }); return s; };
const quiet = { agents: [{ label: SUP, status: 'idle' }, { label: 'sbx: stream-1', status: 'done' }], works: {}, supervisors: [SUP], gitClean: true, nowMs: ms };

test('a queued restart waits for a quiet factory and names what it waits on', () => {
  const request = queued().state.restartRequest;
  assert.deepEqual(restartGate({ ...quiet, request }), { go: true, waiting: [] });
  const busy = restartGate({ ...quiet, request, gitClean: false, agents: [{ label: 'sbx: stream-1', status: 'working' }],
    works: { 'W-1': { id: 'W-1', stream: SUP, assignments: [{ id: 'R1', status: 'started' }] } } });
  assert.equal(busy.go, false);
  assert.deepEqual(busy.waiting, ['uncommitted changes in the factory repo', 'sbx: stream-1 is working', `${SUP} has a job running`]);
  assert.equal(restartGate({ ...quiet, request: null }).go, false, 'nothing queued, nothing runs');
});

// W-1492: the 12-30 11:54Z restart killed stream-2's recycle after the old sandbox went and before the new one got its
// baseline, so its worker had no factory MCP and every stream-2 job parked for hours.
test('a queued restart waits while a worker sandbox is mid-recycle, but not on a failed one', () => {
  const request = queued().state.restartRequest;
  assert.deepEqual(restartGate({ ...quiet, request, recycling: { u2: { step: 'replacing the sandbox' } } }), { go: false, waiting: ['u2 is mid-recycle (replacing the sandbox)'] });
  assert.equal(restartGate({ ...quiet, request, recycling: { u2: { step: 'failed', failed: 'sbx rm timed out' } } }).go, true, 'a failed recycle is the lead\'s to fix; a restart may help it');
});

test('one restart carries every request made before it starts; a request after it starts queues the next one', () => {
  const s = queued();
  s.append({ kind: 'restart_request', payload: { reason: '34fa023 for W-911' } }, { now: '2026-12-08T22:01:00.000Z', by: 'local-head' });
  assert.deepEqual(s.state.restartRequest.by, ['factory-developer', 'local-head']);
  assert.equal(s.state.restartRequest.at, T, 'still the first request');
  s.append({ kind: 'restart_start', payload: {} }, { now: '2026-12-08T22:05:00.000Z', by: 'factory (restart)' });
  assert.equal(restartGate({ ...quiet, request: s.state.restartRequest, nowMs: Date.parse('2026-12-08T22:06:00Z') }).go, false, 'never two at once');
  assert.equal(restartGate({ ...quiet, request: s.state.restartRequest, nowMs: Date.parse('2026-12-08T22:16:00Z') }).go, true, 'a restart that never came back is retried');
  assert.equal(restartCarried(s.state.restartRequest, '2026-12-08T22:05:30.000Z'), true);
  s.append({ kind: 'restart_request', payload: { reason: 'late commit' } }, { now: '2026-12-08T22:05:10.000Z', by: 'factory-developer' });
  assert.equal(s.state.restartRequest.startedAt, null);
  assert.equal(restartCarried(s.state.restartRequest, '2026-12-08T22:05:05.000Z'), false, 'the next boot carries it, not this one');
  s.append({ kind: 'restart_done', payload: { version: 'abc1234' } }, { now: '2026-12-08T22:30:00.000Z', by: 'factory (restart)' });
  assert.equal(s.state.restartRequest, null);
});

test('an agent or the dashboard queues a restart through the API, which needs a reason, and the board shows it', async () => {
  const store = openStore(':memory:', { supervisors: [] });
  const server = http.createServer(createApi({ store, config: { roles: {}, routing: { supervisors: {} } }, now: () => T, observed: () => ({ restartWaiting: ['sbx: stream-2 is working'] }) }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`, post = body => fetch(`${base}/api/restart`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ reason: 'caf01b3 for W-910', by: 'factory-developer' })).status, 200);
    const b = await (await fetch(`${base}/api/board`)).json();
    assert.deepEqual([b.restart.by, b.restart.reasons, b.restart.waiting], [['factory-developer'], ['caf01b3 for W-910'], ['sbx: stream-2 is working']]);
  } finally { server.close(); }
});

test('the live server carries out the queue: one restart script, run detached, and W-814 queues rather than asking Alex', () => {
  const live = readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8');
  assert.match(live, /every\(30000, restartQueueTick\)/);
  assert.match(live, /bin\/restart\.mjs'\)\], \{[^}]*detached: true/);
  assert.match(live, /kind: 'restart_request', payload: restart/);
  const script = readFileSync(new URL('../bin/restart.mjs', import.meta.url), 'utf8');
  assert.match(script, /replayCheck\(snap/, 'checks the DB replays under the new code before stopping anything');
  assert.match(script, /--check/);
  assert.match(readFileSync(new URL('../views/index.html', import.meta.url), 'utf8'), /id="restartBtn"/);
});

test('the boot that carries a restart tells each seat that queued it, never the dashboard or the factory itself', () => {
  const s = queued('factory (version)');
  for (const by of ['factory-developer', 'Alex (dashboard)', 'factory.mjs restart']) s.append({ kind: 'restart_request', payload: { reason: 'x' } }, { now: T, by });
  const cmds = restartDoneCommands(s.state.restartRequest, { bootAt: '2026-12-08T22:10:00.000Z', version: 'abc1234', seats: ['factory-developer', 'local-head'] });
  assert.deepEqual(cmds.map(c => c.kind === 'message' ? c.payload.to : c.kind), ['restart_done', 'factory-developer']);
  assert.deepEqual(restartDoneCommands(s.state.restartRequest, { bootAt: '2026-12-08T21:59:00.000Z', version: 'abc1234', seats: [] }), [], 'a boot before the request carries nothing');
});

test('a restart whose checks failed waits for a new commit instead of retrying the same one', () => {
  const s = queued();
  s.append({ kind: 'restart_start', payload: {} }, { now: T, by: 'factory (restart)' });
  s.append({ kind: 'restart_failed', payload: { head: 'bad1234', why: 'node --check failed on core/x.mjs' } }, { now: T, by: 'factory (restart)' });
  const later = { ...quiet, request: s.state.restartRequest, nowMs: ms + 3600000 };
  assert.deepEqual(restartGate({ ...later, head: 'bad1234' }), { go: false, waiting: ['a fix: the restart checks failed on bad1234 (node --check failed on core/x.mjs)'] });
  assert.equal(restartGate({ ...later, head: 'fix5678' }).go, true, 'a new commit gets a fresh try');
});

test('a restart that has waited an hour holds new jobs on every stream so quiet can come; a fresh or running one holds nothing', () => {
  const at = '2026-12-14T16:38:00.000Z', streams = ['sup: a', 'sup: b'], t = m => Date.parse(at) + m * 60000;
  assert.deepEqual(restartHolds(null, streams, t(300)), []);
  assert.deepEqual(restartHolds({ at }, streams, t(59)), []);
  assert.deepEqual(restartHolds({ at }, streams, t(60)).map(([s]) => s), streams);
  assert.match(restartHolds({ at }, streams, t(60))[0][1], /restart queued at 16:38Z waits for running jobs/);
  assert.deepEqual(restartHolds({ at, startedAt: at }, streams, t(300)), [], 'once it runs, nothing to hold');
  assert.equal(restartHolds({ at }, streams, t(119)).length, streams.length);
  assert.deepEqual(restartHolds({ at }, streams, t(120)), [], 'after an hour of holding, idle streams take work again (W-1394)');
});
