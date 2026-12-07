import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../core/store.mjs';
import { captureManifests, MANIFEST_FROM } from '../core/manifest.mjs';
import { checkConfig } from '../core/preflight.mjs';
import { toolsFor } from '../mcp/server.mjs';

// Evolution phase 1 step 3: what a run actually ran with, kept so a later reader needn't trust today's files.
const SUP = 'sup: stream-2', T = '2026-11-13T18:00:00.000Z';
const sha = s => createHash('sha256').update(s).digest('hex');

function started(at = T) {
  const store = openStore(':memory:', { supervisors: [SUP] });
  store.append({ kind: 'create', payload: { title: 'x', stream: SUP } }, { now: at, by: SUP });
  const w = store.state.work['W-1'];
  Object.assign(w, { stream: SUP, head: 'b'.repeat(40) });
  w.assignments = [{ id: 'R1', kind: 'implementation', owner: 'sbx: stream-2', status: 'started', version: 1, brief: null,
    evidence: 'Brief ~/Code/plans/w1-r1-brief.md (VM /tmp/brief/).', at, history: [{ status: 'queued', at }], startedFrom: { head: 'c'.repeat(40) } }];
  return store;
}

const FILES = { '/h/Code/plans/w1-r1-brief.md': 'brief text', '/h/role.md': 'role', '/h/dod.md': 'dod' };
const io = root => ({ root, now: () => T, home: '/h', factoryVersion: 'abc1234', config: '{"a":1}',
  instructions: { 'stream-supervisor role': '/h/role.md', 'definition of done': '/h/dod.md', 'internal review (codex)': '/h/missing.md' },
  read: async p => { if (!(p in FILES)) throw new Error(`ENOENT ${p}`); return Buffer.from(FILES[p]); },
  harness: stream => stream === SUP ? { agent: 'codex', sandbox: 'herdr-x', model: 'gpt-5.6-sol', effort: 'high' } : null });

test('a started run gets one manifest: identity, code, config, harness, and each instruction file kept by hash', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spamton-mf-'));
  const store = started();
  await captureManifests(store, io(root));
  await captureManifests(store, io(root));
  const all = Object.values(store.state.manifests);
  assert.equal(all.length, 1, 'once per attempt');
  const [m] = all;
  assert.deepEqual(m.run, { work: 'W-1', assignment: 'R1', version: 1, attempt: 1, kind: 'implementation', owner: 'sbx: stream-2', stream: SUP });
  assert.deepEqual([m.startHead, m.factoryVersion, m.config], ['c'.repeat(40), 'abc1234', sha('{"a":1}')]);
  assert.deepEqual(m.harness, { agent: 'codex', sandbox: 'herdr-x', model: { requested: 'gpt-5.6-sol', observed: 'unavailable' }, effort: { requested: 'high', observed: 'unavailable' } });
  const by = Object.fromEntries(m.instructions.map(i => [i.name, i]));
  assert.equal(by.brief.sha256, sha('brief text'));
  assert.equal(readFileSync(join(root, sha('brief text').slice(0, 2), sha('brief text')), 'utf8'), 'brief text');
  assert.equal(by['definition of done'].sha256, sha('dod'));
  assert.deepEqual([by['internal review (codex)'].sha256, by['internal review (codex)'].unavailable], [null, 'ENOENT /h/missing.md']);
});

test('a brief named relative to ~/Code in the evidence (the supervisor\'s cwd) is kept, not mistaken for a sandbox file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spamton-mf-'));
  const store = started();
  store.state.work['W-1'].assignments[0].evidence = 'Fixes F-1. Brief plans/w1-r1-brief.md.';
  await captureManifests(store, io(root));
  const [m] = Object.values(store.state.manifests);
  assert.equal(m.instructions.find(i => i.name === 'brief').sha256, sha('brief text'));
});

test('a run started before manifests existed is left alone', async () => {
  const store = started('2026-11-12T00:00:00.000Z');
  assert.ok('2026-11-12T00:00:00.000Z' < MANIFEST_FROM);
  await captureManifests(store, io(tmpdir()));
  assert.deepEqual(store.state.manifests || {}, {});
});

test('config preflight names what the runtime would trip on: unknown roles, harnesses, worker labels, files and record ids', () => {
  const ROLES = { 'stream-supervisor': [], 'factory-developer': [] }, exists = p => !p.includes('missing');
  const ok = { roles: { 'triage board worker': 'factory-developer' }, routing: { supervisors: { 'sup: s1': { worker: 'sbx: s1' }, 'sup: s2': { worker: 'sbx: s2', agent: 'codex' }, 'sup: host': { howTo: '~/x.md' } } },
    recycle: { host: 'sbx' }, factory: { seats: [{ label: 'board lead', role: 'factory-developer' }] }, autoDispatch: { exclude: ['W-1'] } };
  assert.deepEqual(checkConfig(ok, { roles: ROLES, exists }), []);
  const bad = { roles: { x: 'no-such-role' }, routing: { supervisors: { 'sup: s1': { worker: 'stream-1' }, 'sup: s2': { worker: 'sbx: s2', agent: 'gemini' }, 'sup: host': { howTo: '~/missing.md' } } },
    recycle: { host: 'missing-host' }, factory: { seats: [{ label: 'y', role: 'nobody' }] }, autoDispatch: { exclude: ['nope'] } };
  const found = checkConfig(bad, { roles: ROLES, exists }).join('\n');
  for (const want of [/no-such-role/, /"stream-1"/, /gemini/, /missing\.md/, /missing-host/, /nobody/, /"nope"/]) assert.match(found, want);
});

test("a cold reader sees a run's manifest on the board, next to its artifacts", async () => {
  const http = await import('node:http');
  const { createApi } = await import('../core/api.mjs');
  const root = mkdtempSync(join(tmpdir(), 'spamton-mf-'));
  const store = started();
  await captureManifests(store, io(root));
  const server = http.createServer(createApi({ store, config: { routing: { supervisors: { [SUP]: {} } } }, artifactRoot: root }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  try {
    const s = await (await fetch(`http://127.0.0.1:${server.address().port}/api/state`)).json();
    assert.deepEqual(Object.keys(s.manifests), ['W-1/R1/1']);
  } finally { server.close(); }
  const { readRecord } = await import('../mcp/server.mjs');
  const r = readRecord({ work: store.state.work, manifests: store.state.manifests, artifacts: {} }, 'W-1');
  assert.equal(r.manifests[0].key, 'W-1/R1/1');
  assert.match(r.manifests[0].instructions.find(i => i.name === 'brief').url, /^\/api\/artifacts\/[0-9a-f]{64}$/);
});

// Phase 2 step 2: each run records the spec it started against; the first attempt's is the assignment's contract.
test("a run's manifest records its spec resolution; the first attempt's stays the assignment's contract after a resume", async () => {
  const { pinnedSpec } = await import('../core/manifest.mjs');
  const store = started();
  const pin = v => ({ status: 'resolved', slug: 'p', commit: `c${v}`, specBlob: `b${v}`, tasks: ['111'], reqs: { 'REQ-001': { text: `v${v}`, removed: false } } });
  let v = 1;
  const withSpec = root => ({ ...io(root), spec: w => (assert.equal(w.id, 'W-1'), pin(v)) });
  await captureManifests(store, withSpec(tmpdir()));
  assert.deepEqual(store.state.manifests['W-1/R1/1'].spec, pin(1));
  // Parked, then resumed after the spec moved on: the resume records what it saw, the contract doesn't move.
  const a = store.state.work['W-1'].assignments[0];
  a.history.push({ status: 'started', at: T }, { status: 'blocked', at: '2026-11-14T00:00:00.000Z' });
  v = 2;
  await captureManifests(store, withSpec(tmpdir()));
  assert.equal(store.state.manifests['W-1/R1/2'].spec.commit, 'c2');
  assert.equal(pinnedSpec(store.state, 'W-1', 'R1').commit, 'c1');
  assert.equal(pinnedSpec(store.state, 'W-1', 'R9'), null, 'no manifest, no pin');
});

test('a manifest written without a spec reader has no spec field, as before', async () => {
  const store = started();
  await captureManifests(store, io(tmpdir()));
  assert.ok(!('spec' in store.state.manifests['W-1/R1/1']));
});

test('a supervisor can name the brief on assign, and that path is the one the manifest keeps', async () => {
  const assign = toolsFor('stream-supervisor').find(t => t.name === 'assign');
  assert.ok(assign.inputSchema.properties.brief, 'assign takes a brief path');
  const root = mkdtempSync(join(tmpdir(), 'spamton-mf-'));
  const store = started();
  Object.assign(store.state.work['W-1'].assignments[0], { brief: '~/Code/plans/w1-r1-brief.md', evidence: 'Fixes F-1.' });
  await captureManifests(store, io(root));
  assert.equal(Object.values(store.state.manifests)[0].instructions.find(i => i.name === 'brief').sha256, sha('brief text'));
});
