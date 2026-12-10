import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { openStore, streamsOff } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { autoDispatchPlan } from '../core/dispatch.mjs';

// W-1026 (Alex, 12-10): a stream switched off takes no new work, fixes or re-reviews until it is switched back on.
const T = '2026-12-10T18:00:00.000Z', S1 = 'sup: stream-1', S2 = 'sup: stream-2';
const config = { roles: {}, routing: { supervisors: { [S1]: { worker: 'sbx: stream-1' }, [S2]: { worker: 'sbx: stream-2' } } } };

async function serve() {
  const store = openStore(':memory:', { supervisors: [S1, S2] });
  const server = http.createServer(createApi({ store, config, now: () => T }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const flip = async body => fetch(`${base}/api/stream-off`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1' }, body: JSON.stringify(body) });
  return { store, flip, board: async () => (await fetch(`${base}/api/board`)).json(), close: () => server.close() };
}

test('a stream switched off on the dashboard is held with who and why, and switching it on releases it', async () => {
  const f = await serve();
  try {
    assert.equal((await f.flip({ stream: S2, off: true, why: 'Codex spend cap' })).status, 200);
    assert.deepEqual([...streamsOff(f.store.state)], [[S2, 'switched off by Alex (dashboard): Codex spend cap']]);
    const b = await f.board();
    assert.deepEqual([b.streams, b.streamsOff[S2].by], [[S1, S2], 'Alex (dashboard)']);
    assert.equal((await f.flip({ stream: S2, off: false })).status, 200);
    assert.deepEqual([...streamsOff(f.store.state)], []);
    assert.equal((await f.flip({ stream: 'sup: nope', off: true })).status, 400);
  } finally { f.close(); }
});

test("work for an off stream goes to the next free stream", () => {
  const store = openStore(':memory:', { supervisors: [S1, S2] });
  const w = { id: 'W-1', title: 'x', phase: 'ready', priority: 3, createdAt: T, requests: [], assignments: [], updates: [] };
  const to = () => { const [p] = autoDispatchPlan([w], { supervisors: config.routing.supervisors, drain: streamsOff(store.state) }); return p.owner || p.to; };
  assert.equal(to(), S1, 'config order breaks the tie');
  store.append({ kind: 'stream_off', payload: { stream: S1, off: true } }, { now: T, by: 'Alex (dashboard)' });
  assert.equal(to(), S2);
});

test('the live loop reads stream holds from the log, not config, and the page has the switch', () => {
  assert.match(readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8'), /streamsOff\(store\.state\)/);
  assert.doesNotMatch(readFileSync(new URL('../core/agents.mjs', import.meta.url), 'utf8'), /'hold'/);
  assert.match(readFileSync(new URL('../views/index.html', import.meta.url), 'utf8'), /\/api\/stream-off/);
});
