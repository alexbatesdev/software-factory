import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { caseOf, devLog, projectLog, projectOf } from '../core/cases.mjs';

// Phase 3 (recalibration 12-07): a record as a replayable case, and dev logs, all served only behind taskCases.enabled.
const T = '2026-12-07T18:00:00.000Z', SUP = 'sup: stream-1';
const config = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));

function fixture() {
  const store = openStore(':memory:', { supervisors: [SUP] });
  store.append({ kind: 'create', payload: { title: 'Add the export button', links: { pr: 'https://github.com/acme-org/app/pull/7' } } }, { now: T, by: 'test' });
  store.append({ kind: 'create', payload: { title: 'Plan it' } }, { now: T, by: 'test' });
  const s = store.state, w = s.work['W-1'];
  w.updates.push({ at: '2026-12-07T19:00:00.000Z', by: SUP, text: 'Worker started on the branch.' });
  w.assignments = [
    { id: 'R1', kind: 'implementation', owner: 'sbx: stream-1', status: 'done', version: 2, at: T, history: [{ status: 'queued', at: T }, { status: 'started', at: '2026-12-07T20:00:00.000Z' }] },
    { id: 'R2', kind: 'fixes', owner: 'sbx: stream-1', status: 'queued', version: 1, at: T, history: [] },
  ];
  w.reviews = [{ head: 'a'.repeat(40), result: 'findings', by: 'sbx: stream-1 internal-review', at: '2026-12-07T20:30:00.000Z' }];
  w.findings = [{ id: 'F1', text: 'Null org breaks the export', severity: 'P1', status: 'open', reviewHead: 'a'.repeat(40), note: null }];
  s.manifests = { 'W-1/R1/1': { key: 'W-1/R1/1', startHead: null, config: 'c'.repeat(64), factoryVersion: 'abc1234', harness: { agent: 'claude' },
    instructions: [{ name: 'brief', path: '/h/b.md', sha256: 'b'.repeat(64) }, { name: 'definition of done', sha256: 'd'.repeat(64) }],
    spec: { status: 'resolved', slug: '2026-11-exports', commit: 'e'.repeat(40), reqs: { 'REQ-001': { text: 'x' } } } } };
  s.work['W-2'].source = { key: 'project:2026-11-exports' };
  s.questions['DQ-1'] = { title: 'CSV or XLSX?', work: 'W-1', from: SUP, status: 'answered', at: '2026-12-07T18:30:00.000Z', answer: { choice: 'a', note: 'CSV', at: '2026-12-07T18:45:00.000Z', by: 'local-head' } };
  return store;
}

test('a case carries each run\'s pinned inputs and outcome, and names every input it lacks', () => {
  const c = caseOf(fixture().state, 'W-1');
  assert.equal(c.project, '2026-11-exports');
  assert.deepEqual(c.runs.map(r => [r.id, r.attempts.length]), [['R1', 1], ['R2', 0]]);
  const [a] = c.runs[0].attempts;
  assert.equal(a.brief, 'b'.repeat(64));
  assert.deepEqual(a.spec, { status: 'resolved', slug: '2026-11-exports', commit: 'e'.repeat(40), reqs: ['REQ-001'] });
  assert.deepEqual(a.instructions.map(i => i.name), ['definition of done'], 'the brief is its own field');
  assert.equal(c.findings[0].source, 'internal review');
  assert.deepEqual(c.missing, [], 'a first build has no start head to miss');
});

test('a run with no manifest or no brief is listed as missing, never filled in', () => {
  const s = fixture().state;
  Object.assign(s.work['W-1'].assignments[1], { status: 'started', history: [{ status: 'queued', at: '2026-12-07T21:05:00.000Z' }] });
  s.manifests['W-1/R1/1'].instructions = [];
  assert.deepEqual(caseOf(s, 'W-1').missing, ['R1 attempt 1: brief not recorded', 'R2 attempt 1: no manifest']);
});

test('a record\'s project comes from its own planning job or the spec its runs were pinned to', () => {
  const s = fixture().state;
  assert.equal(projectOf(s, s.work['W-2']), '2026-11-exports');
  assert.equal(projectOf(s, s.work['W-1']), '2026-11-exports');
  delete s.manifests['W-1/R1/1'].spec;
  assert.equal(projectOf(s, s.work['W-1']), null);
});

test('dev logs list notes and questions in time order; a project log interleaves its records', () => {
  const s = fixture().state;
  const log = devLog(s, 'W-1').split('\n').filter(l => l.startsWith('- ') && !l.endsWith('Created.'));
  assert.match(log[0], /Asked DQ-1: CSV or XLSX\?/);
  assert.match(log[1], /Answered DQ-1: a \(CSV\)/);
  assert.match(log.at(-1), /Worker started on the branch\./);
  s.work['W-2'].updates.push({ at: '2026-12-07T18:40:00.000Z', by: SUP, text: 'Plan drafted.' });
  const p = projectLog(s, '2026-11-exports').split('\n').filter(l => l.startsWith('- ') && !l.endsWith('Created.'));
  assert.match(p[1], /W-2 · sup: stream-1 · Plan drafted\./);
  assert.equal(projectLog(s, 'no-such-project'), null);
});

async function serve(enabled) {
  const store = fixture();
  const server = http.createServer(createApi({ store, config: { ...config, taskCases: { enabled } }, now: () => T }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('with taskCases off (the shipped config) the case and dev-log routes do not exist', async () => {
  assert.equal(config.taskCases.enabled, false);
  const f = await serve(false);
  try {
    for (const p of ['/api/case/W-1', '/api/devlog/W-1', '/api/devlog/project/2026-11-exports']) assert.equal((await fetch(f.base + p)).status, 404, p);
  } finally { f.close(); }
});

test('with taskCases on, the routes serve the case as JSON and dev logs as markdown', async () => {
  const f = await serve(true);
  try {
    assert.equal((await (await fetch(`${f.base}/api/case/W-1`)).json()).project, '2026-11-exports');
    const r = await fetch(`${f.base}/api/devlog/project/2026-11-exports`);
    assert.match(r.headers.get('content-type'), /markdown/);
    assert.match(await r.text(), /^# Dev log: project 2026-11-exports/);
    assert.equal((await fetch(`${f.base}/api/case/W-99`)).status, 404);
  } finally { f.close(); }
});

test('Phase 4: the replayable count says how many records have every run input, and which inputs the rest lack', async () => {
  const { replayable } = await import('../core/cases.mjs');
  const s = fixture().state;
  assert.deepEqual(replayable(s), { records: 1, replayable: 1, gaps: {} }, 'W-2 has no runs; W-1\'s one attempt has its manifest and brief');
  s.work['W-1'].assignments.push({ id: 'R3', kind: 'review', owner: 'sbx: stream-1', status: 'done', version: 2, at: T, history: [{ status: 'queued', at: T }, { status: 'started', at: T }] });
  assert.deepEqual(replayable(s), { records: 1, replayable: 0, gaps: { 'no manifest': 1 } });
});
