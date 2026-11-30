import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { signedOff } from '../core/support.mjs';

const S1 = 'sup: stream-1', NOW = '2026-11-30T20:00:00.000Z';
const config = { roles: { 'local-head': 'local-head', 'board lead': 'factory-lead' }, routing: { supervisors: { [S1]: {} } } };
const ROOT = { cause: 'The ADP job title row carries the level.', evidence: 'app/x.rb:12; the customer screenshot shows the title row.', unverified: "Kyverna's staged rows.", alternatives: 'Historical assignment: the task says one position.' };
const ask = (checkpoint, details, extra = {}) => ({ title: `${checkpoint} for W-1`, work: 'W-1', wwbd: 'no passage applies', checkpoint, details, distinct: true, ...extra });

async function serve({ support = true } = {}) {
  const store = openStore(':memory:', { supervisors: [S1] });
  const server = http.createServer(createApi({ store, config, now: () => NOW }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const act = async (seat, action, args) => {
    const r = await fetch(`${base}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': seat, 'x-factory': '1' }, body: JSON.stringify({ action, args }) });
    return [r.status, await r.json()];
  };
  await act('local-head', 'create', { title: 'Customer case' });
  if (support) store.append({ kind: 'update', target: 'W-1', payload: { support: true } }, { now: NOW, by: 'test' });
  return { store, act, close: () => server.close() };
}

test('a checkpoint is asked only on a support record, with every detail Alex signs off and nothing sent outside the factory (W-677)', async () => {
  const plain = await serve({ support: false });
  try { assert.equal((await plain.act(S1, 'ask', ask('root-cause', ROOT)))[0], 409); } finally { plain.close(); }
  const f = await serve();
  try {
    const [code, body] = await f.act(S1, 'ask', ask('root-cause', { cause: 'x' }));
    assert.equal(code, 400);
    assert.match(body.error, /evidence.*unverified.*alternatives/);
    assert.match((await f.act(S1, 'ask', ask('root-cause', ROOT, { audience: 'product' })))[1].error, /nothing is posted outside/);
    assert.equal((await f.act(S1, 'ask', ask('ready', {})))[0], 400, 'a ready checkpoint needs a PR head');
    assert.equal((await f.act(S1, 'ask', ask('root-cause', ROOT, { options: [{ key: 'z', text: 'ship it' }], recommend: 'z' })))[0], 200);
    const q = f.store.state.questions['TB-1'];
    assert.equal(q.checkpoint, 'root-cause');
    assert.deepEqual(q.details, ROOT);
    assert.deepEqual(q.options.map(o => o.key), ['a', 'b'], 'the factory sets the options, so "a" always means signed off');
  } finally { f.close(); }
});

test('a checkpoint counts only once Alex signs it off: sent back, withdrawn or asked at another head never passes (W-677)', async () => {
  const f = await serve();
  try {
    await f.act(S1, 'ask', ask('root-cause', ROOT));
    assert.equal(signedOff(f.store.state, 'W-1', 'root-cause'), false, 'open');
    await f.act('local-head', 'answer', { id: 'TB-1', choice: 'b', note: 'check the staged rows first' });
    assert.equal(signedOff(f.store.state, 'W-1', 'root-cause'), false, 'sent back');
    await f.act(S1, 'ask', ask('root-cause', ROOT));
    await f.act(S1, 'ask', { withdraw: 'TB-2', note: 'new evidence' });
    assert.equal(signedOff(f.store.state, 'W-1', 'root-cause'), false, 'withdrawn');
    await f.act(S1, 'ask', ask('root-cause', ROOT));
    await f.act('local-head', 'answer', { id: 'TB-3', choice: 'a' });
    assert.equal(signedOff(f.store.state, 'W-1', 'root-cause'), true);
    assert.equal(signedOff(f.store.state, 'W-1', 'intake'), false, 'each checkpoint is signed on its own');
    f.store.state.work['W-1'].head = 'abc1234';
    await f.act(S1, 'ask', ask('ready', {}));
    await f.act('local-head', 'answer', { id: 'TB-4', choice: 'a' });
    assert.equal(signedOff(f.store.state, 'W-1', 'ready', { head: 'abc1234' }), true);
    assert.equal(signedOff(f.store.state, 'W-1', 'ready', { head: 'def5678' }), false, 'a new head needs a new sign-off');
  } finally { f.close(); }
});

test('a support PR is marked ready only after Alex signs off the ready checkpoint at its head; other records are untouched (W-677)', async () => {
  const { derivedCtx } = await import('../core/store.mjs'), { prReadyPreflight } = await import('../core/work.mjs');
  const gated = f => prReadyPreflight(f.store.state.work['W-1'], null, derivedCtx(f.store.state, 'W-1')).some(r => /W-677/.test(r));
  const plain = await serve({ support: false });
  try { plain.store.state.work['W-1'].head = 'abc1234'; assert.equal(gated(plain), false); } finally { plain.close(); }
  const f = await serve();
  try {
    f.store.state.work['W-1'].head = 'abc1234';
    assert.equal(gated(f), true);
    await f.act(S1, 'ask', ask('ready', {}));
    await f.act('local-head', 'answer', { id: 'TB-1', choice: 'a' });
    assert.equal(gated(f), false);
    f.store.state.work['W-1'].head = 'def5678';
    assert.equal(gated(f), true, 'a fixes push after the sign-off needs a new one');
  } finally { f.close(); }
});

test('an implementation round on support work is refused until Alex signs off intake and root cause, however it is assigned (W-677)', async () => {
  const f = await serve();
  const impl = n => f.act('board lead', 'assign', { work: 'W-1', assignmentId: `R${n}`, kind: 'implementation', status: 'queued', owner: S1, evidence: 'brief' });
  try {
    assert.equal((await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R1', kind: 'discovery', status: 'started', owner: S1, evidence: 'brief' }))[0], 200, 'diagnosis may start at once');
    const [code, body] = await impl(2);
    assert.equal(code, 409);
    assert.match(body.error, /intake and root-cause/);
    await f.act(S1, 'ask', ask('intake', { threadRead: 'All 6 comments.', facts: 'One position each.', hypothesis: "Casey: the ADP job title's level." }));
    await f.act('local-head', 'answer', { id: 'TB-1', choice: 'a' });
    assert.match((await impl(2))[1].error, /root-cause checkpoint/);
    await f.act(S1, 'ask', ask('root-cause', ROOT));
    await f.act('local-head', 'answer', { id: 'TB-2', choice: 'a' });
    assert.equal((await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R2', kind: 'implementation', status: 'queued', owner: S1, evidence: 'brief', supersedes: 'R1', expectedVersion: 1 }))[0], 200);
  } finally { f.close(); }
});

test("a merged support record stays open until Alex signs off that the customer's case is fixed; one merged before W-677 still replays as done", async () => {
  const { mergeCloses } = await import('../core/units.mjs');
  const pr = 'https://github.com/builtforteams/built-rails/pull/1';
  const merge = (f, now) => f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'merged', prs: [{ url: pr, state: 'MERGED' }] } }, { now, by: 'poller (merged)' });
  const old = await serve();
  try { merge(old, '2026-11-20T00:00:00.000Z'); assert.equal(old.store.state.work['W-1'].phase, 'done'); } finally { old.close(); }
  const f = await serve();
  try {
    f.store.append({ kind: 'update', target: 'W-1', payload: { links: { pr } } }, { now: NOW, by: 'test' });
    merge(f, NOW);
    assert.equal(f.store.state.work['W-1'].phase, 'awaiting_confirmation');
    assert.deepEqual(mergeCloses(f.store.state.work, {}, { prState: () => 'MERGED', openQuestions: () => 0, track: () => 'auto' }), [], 'the merge poller does not close it again');
    await f.act(S1, 'ask', ask('confirmed', { evidence: 'Casey on the task: the customer sees the right grades now (link).' }));
    await f.act('local-head', 'answer', { id: 'TB-1', choice: 'b', note: 'that was before the deploy' });
    assert.equal(f.store.state.work['W-1'].phase, 'awaiting_confirmation', 'sent back: still open');
    await f.act(S1, 'ask', ask('confirmed', { evidence: 'Casey, after the deploy (link).' }));
    await f.act('local-head', 'answer', { id: 'TB-2', choice: 'a' });
    assert.equal(f.store.state.work['W-1'].phase, 'done');
    assert.equal(f.store.state.work['W-1'].completion.confirmed.question, 'TB-2');
  } finally { f.close(); }
});
