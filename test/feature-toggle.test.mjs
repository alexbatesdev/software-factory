import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, featureOn, FEATURE_TOGGLES } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';

// W-885: Alex flips the W-639 and W-640 away features from the dashboard, no config edit or restart.
const T = '2026-12-07T22:00:00.000Z', config = { roles: {}, routing: { supervisors: {} }, decisionRouting: { enabled: true }, escalation: { enabled: false }, rerequest: { enabled: false }, ciRerun: { enabled: false } };

async function serve() {
  const store = openStore(':memory:', { supervisors: [] });
  const server = http.createServer(createApi({ store, config, now: () => T }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const flip = async body => fetch(`${base}/api/feature-toggle`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1' }, body: JSON.stringify(body) });
  return { store, flip, board: async () => (await fetch(`${base}/api/board`)).json(), close: () => server.close() };
}

test('the board shows each feature as config sets it until Alex flips it, then as flipped, with who and when', async () => {
  const f = await serve();
  try {
    const off = { enabled: false };
    assert.deepEqual((await f.board()).toggles, { decisionRouting: { enabled: true }, escalation: off, rerequest: off, ciRerun: off, supportTwoGates: off, priorityScore: off, routines: off, claudeFailover: off });
    assert.equal((await f.flip({ name: 'escalation', enabled: true })).status, 200);
    assert.equal((await f.flip({ name: 'decisionRouting', enabled: false })).status, 200);
    assert.deepEqual((await f.board()).toggles, { decisionRouting: { enabled: false, at: T, by: 'Alex (dashboard)' }, escalation: { enabled: true, at: T, by: 'Alex (dashboard)' }, rerequest: off, ciRerun: off, supportTwoGates: off, priorityScore: off, routines: off, claudeFailover: off });
  } finally { f.close(); }
});

test('a flip is an event in the log, so it survives a restart and wins over config.json', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'spamton-toggle-')), 'f.db');
  const s = openStore(db, { supervisors: [] });
  s.append({ kind: 'feature_toggle', payload: { name: 'escalation', enabled: true } }, { now: T, by: 'Alex (dashboard)' });
  s.close?.();
  const replayed = openStore(db, { supervisors: [] });
  assert.equal(featureOn(replayed.state, { escalation: { enabled: false } }, 'escalation'), true);
  assert.equal(featureOn(replayed.state, { decisionRouting: { enabled: false } }, 'decisionRouting'), false, 'unflipped features follow config.json');
  replayed.close?.();
});

test('a feature not on the dashboard list can not be flipped', async () => {
  const f = await serve();
  try {
    assert.equal((await f.flip({ name: 'taskCases', enabled: true })).status, 400);
    assert.equal((await f.flip({ name: 'prThreadQuestions', enabled: true })).status, 400, 'review-thread questions ride on decisionRouting');
    assert.equal(f.store.state.toggles, undefined);
  } finally { f.close(); }
});

test('the dashboard has a button per feature that posts the flip', () => {
  const html = readFileSync(new URL('../views/index.html', import.meta.url), 'utf8');
  for (const n of FEATURE_TOGGLES) assert.match(html, new RegExp(`data-name="${n}"`));
  assert.match(html, /\/api\/feature-toggle/);
  assert.match(readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8'), /featureOn\(store\.state, fresh, 'decisionRouting'\)/);
});

test("Alex's off-by-choice features (W-874 escalation, W-816 re-requests, W-883 CI rerun) follow the dashboard flip, not only config.json", async () => {
  const f = await serve();
  try {
    for (const name of ['escalation', 'rerequest', 'ciRerun']) {
      assert.equal(featureOn(f.store.state, config, name), false);
      assert.equal((await f.flip({ name, enabled: true })).status, 200);
      assert.equal(featureOn(f.store.state, config, name), true, name);
    }
    const live = readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8') + readFileSync(new URL('../core/api.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(live, /config\.(escalation|rerequest|ciRerun)\?\.enabled/, 'every read goes through featureOn');
  } finally { f.close(); }
});
