import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { rerunsDue, rerunVerdict } from '../core/reruns.mjs';

// DQ-332 a (Alex 12-07): a flake verdict while the PR is still red names one CircleCI rerun, and the factory follows it.
const S1 = 'sup: stream-1', PR = 'https://github.com/acme-org/app/pull/9', H = 'b'.repeat(40), NOW = '2026-12-07T22:00:00.000Z';
const C = 'ci/circleci: feature-tests', T = 'spec/features/calendar_spec.rb::shows one level down';
const config = { roles: { 'board lead': 'factory-lead' }, routing: { supervisors: { [S1]: {} } } };

async function serve({ enabled = true, failing = [C] } = {}) {
  const store = openStore(':memory:', { supervisors: [S1] });
  store.appendAll([{ kind: 'create', payload: { title: 'Calendar fix', links: { pr: PR, branch: 'alex/cal' } } }, { kind: 'update', target: 'W-1', payload: { owner: S1, stream: S1 } }], { now: NOW, by: 'test' });
  const w = store.state.work['W-1'];
  Object.assign(w, { head: H, phase: 'awaiting_human_approval' });
  w.findings = [{ id: 'F1', text: 'red', status: 'open', note: null, reviewHead: null, source: { type: 'ci', head: H, tests: { [C]: [T] } } }];
  const server = http.createServer(createApi({ store, config: { ...config, ciRerun: { enabled } }, now: () => NOW, observed: () => ({ prChecks: new Map([[PR, { head: H, failing, links: { [C]: 'https://app.circleci.com/workflow/wf-1/job/job-1' } }]]) }) }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const act = async (action, args) => { const r = await fetch(`${base}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': S1, 'x-factory': '1' }, body: JSON.stringify({ action, args }) }); return [r.status, await r.json()]; };
  const settle = extra => act('settle_finding', { work: 'W-1', findingId: 'F1', status: 'accepted', ...extra });
  return { store, act, settle, close: () => server.close() };
}

test('while the PR is red at its head, a flake verdict waits on Alex to rerun it, and the refusal gives him the workflow page to rerun from (DQ-389 c)', async () => {
  const f = await serve();
  try {
    const [code, body] = await f.settle({ note: `flake: ${T}, passes locally` });
    assert.equal(code, 409);
    assert.match(body.error, /actor "alex" and waitingOn "Alex: rerun CircleCI at bbbbbbb for F1: https:\/\/app\.circleci\.com\/workflow\/wf-1"/);
    assert.doesNotMatch(body.error, /trigger_run/);
    assert.equal((await f.settle({ note: `flake: ${T}`, rerun: 'pipe-1' }))[0], 200);
    assert.deepEqual(f.store.state.work['W-1'].findings[0].rerun, { id: 'pipe-1', head: H, at: NOW });
    assert.deepEqual(rerunsDue(f.store.state), [{ work: 'W-1', finding: 'F1', id: 'pipe-1', head: H }]);
  } finally { f.close(); }
});

test('"red on main", a green PR or the flag off needs no rerun', async () => {
  for (const [opts, note] of [[{}, `red on main: ${T}`], [{ failing: [] }, `flake: ${T}`], [{ enabled: false }, `flake: ${T}`]]) {
    const f = await serve(opts);
    try { assert.equal((await f.settle({ note }))[0], 200, JSON.stringify(opts)); } finally { f.close(); }
  }
});

test('a no-change round\'s flake evidence is judged too: a test red on an earlier head is refused', async () => {
  const f = await serve({ enabled: false });
  try {
    const w = f.store.state.work['W-1'];
    w.findings.unshift({ id: 'F0', text: 'red', status: 'accepted', note: 'flake', reviewHead: null, source: { type: 'ci', head: 'a'.repeat(40), tests: { [C]: [T] } } });
    w.assignments = [{ id: 'R2', kind: 'fixes', owner: 'sbx: stream-1', status: 'started', version: 1, at: NOW, history: [{ status: 'queued', at: NOW }] }];
    const [code, body] = await f.act('done', { work: 'W-1', assignmentId: 'R2', expectedVersion: 1, head: H, noChange: { verifiedOn: H, evidence: `passes locally: ${T}` } });
    assert.equal(code, 409); assert.match(body.error, /F1 can't be settled as a flake: .* was also red at aaaaaaa \(F0\)/);
  } finally { f.close(); }
});

const finding = { id: 'F1', note: 'flake', source: { type: 'ci', head: H, tests: { [C]: [T] } }, rerun: { id: 'pipe-1', head: H } };
test('the rerun decides: green confirms, red on the named check reopens, another commit reopens, still running waits', () => {
  assert.equal(rerunVerdict(finding, { revision: H, jobs: null }), null);
  assert.equal(rerunVerdict(finding, { revision: H, jobs: new Map([[C, { status: 'success', tests: [] }], ['ci/circleci: lint', { status: 'failed', tests: null }]]) }).rerunResult, 'green', 'a check the finding never named is not its business');
  const red = rerunVerdict(finding, { revision: H, jobs: new Map([[C, { status: 'failed', tests: [T] }]]) });
  assert.deepEqual([red.status, red.rerunResult], ['open', 'red']); assert.match(red.note, /red again .*same test: spec\/features\/calendar_spec\.rb::shows one level down.*not a flake, fix it/);
  assert.equal(rerunVerdict(finding, { revision: 'c'.repeat(40), jobs: null }).rerunResult, 'other commit');
});

test('a red rerun reopens the finding and asks for a fixes round; a green one only notes the confirmation', () => {
  const store = openStore(':memory:', { supervisors: [S1] });
  store.append({ kind: 'create', payload: { title: 'x', links: { pr: PR } } }, { now: NOW, by: 'test' });
  const w = store.state.work['W-1'];
  Object.assign(w, { head: H, phase: 'awaiting_human_approval' });
  w.findings = [{ ...finding, status: 'accepted', rerun: { id: 'pipe-1', head: H, at: NOW } }, { ...finding, id: 'F2', status: 'accepted', rerun: { id: 'pipe-2', head: H, at: NOW } }];
  store.append({ kind: 'event', target: 'W-1', payload: { type: 'finding', findingId: 'F2', status: 'accepted', rerunResult: 'green', note: 'flake' } }, { now: NOW, by: 'circleci (rerun)' });
  assert.equal(store.state.work['W-1'].findings[1].status, 'accepted');
  assert.ok(store.state.work['W-1'].updates.some(u => /F2's flake verdict is confirmed: CircleCI rerun pipe-2 went green/.test(u.text)));
  store.append({ kind: 'event', target: 'W-1', payload: { type: 'finding', findingId: 'F1', status: 'open', rerunResult: 'red', note: 'red again: fix it' } }, { now: NOW, by: 'circleci (rerun)' });
  const after = store.state.work['W-1'];
  assert.deepEqual([after.findings[0].status, after.findings[0].rerun.result, after.phase], ['open', 'red', 'fixes']);
  assert.ok(after.requests.some(r => r.type === 'fixes' && !r.ack));
  assert.deepEqual(rerunsDue(store.state), []);
  assert.throws(() => store.append({ kind: 'event', target: 'W-1', payload: { type: 'finding', findingId: 'F1', status: 'open', rerunResult: 'red', note: 'x' } }, { now: NOW, by: 't' }), /no CircleCI rerun waiting/);
});

test('a flake verdict on a red GitHub Actions check needs no CircleCI rerun, which could not prove it', async () => {
  const GH = 'Check i18n files are formatted';
  const f = await serve({ failing: [GH, C] });
  try {
    f.store.state.work['W-1'].findings[0].source = { type: 'ci', head: H, checks: [GH] };
    assert.equal((await f.settle({ note: `flake: ${GH}, passes locally` }))[0], 200);
  } finally { f.close(); }
});
