import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, featureOn } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';

// W-885: Alex flips the W-639 and W-640 away features from the dashboard, no config edit or restart.
const T = '2026-12-07T22:00:00.000Z', config = { roles: {}, routing: { supervisors: {} }, prThreadQuestions: { enabled: false }, decisionRouting: { enabled: true } };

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
    assert.deepEqual((await f.board()).toggles, { prThreadQuestions: { enabled: false }, decisionRouting: { enabled: true } });
    assert.equal((await f.flip({ name: 'prThreadQuestions', enabled: true })).status, 200);
    assert.equal((await f.flip({ name: 'decisionRouting', enabled: false })).status, 200);
    assert.deepEqual((await f.board()).toggles, { prThreadQuestions: { enabled: true, at: T, by: 'Alex (dashboard)' }, decisionRouting: { enabled: false, at: T, by: 'Alex (dashboard)' } });
  } finally { f.close(); }
});

test('a flip is an event in the log, so it survives a restart and wins over config.json', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'spamton-toggle-')), 'f.db');
  const s = openStore(db, { supervisors: [] });
  s.append({ kind: 'feature_toggle', payload: { name: 'prThreadQuestions', enabled: true } }, { now: T, by: 'Alex (dashboard)' });
  s.close?.();
  const replayed = openStore(db, { supervisors: [] });
  assert.equal(featureOn(replayed.state, { prThreadQuestions: { enabled: false } }, 'prThreadQuestions'), true);
  assert.equal(featureOn(replayed.state, { decisionRouting: { enabled: false } }, 'decisionRouting'), false, 'unflipped features follow config.json');
  replayed.close?.();
});

test('only the two away features can be flipped', async () => {
  const f = await serve();
  try {
    assert.equal((await f.flip({ name: 'ciRerun', enabled: true })).status, 400);
    assert.equal(f.store.state.toggles, undefined);
  } finally { f.close(); }
});

test('the dashboard has a button per feature that posts the flip', () => {
  const html = readFileSync(new URL('../views/index.html', import.meta.url), 'utf8');
  for (const n of ['prThreadQuestions', 'decisionRouting']) assert.match(html, new RegExp(`data-name="${n}"`));
  assert.match(html, /\/api\/feature-toggle/);
  assert.match(readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8'), /featureOn\(store\.state, fresh, 'decisionRouting'\)/);
});
