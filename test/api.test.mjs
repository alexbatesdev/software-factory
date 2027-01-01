import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';

const S1 = 'sup: stream-1';
const config = { roles: { 'local-head': 'local-head', 'questions router': 'questions-router', 'board lead': 'factory-lead', 'triage board worker': 'factory-developer' }, routing: { supervisors: { [S1]: {} } } };
async function serve() {
  const store = openStore(':memory:', { supervisors: [S1] });
  const server = http.createServer(createApi({ store, config, now: () => '2026-10-30T20:00:00.000Z' }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const act = async (seat, action, args, headers = { 'x-factory': '1' }) => {
    const r = await fetch(`${base}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': seat, ...headers }, body: JSON.stringify({ action, args }) });
    return [r.status, await r.json()];
  };
  const inbox = async seat => (await (await fetch(`${base}/api/inbox`, { headers: { 'x-seat': seat } })).json()).messages;
  return { store, act, inbox, port: server.address().port, close: () => server.close() };
}

test('a seat may only take its role\'s actions, and unknown callers none', async () => {
  const f = await serve();
  try {
    assert.equal((await f.act('local-head', 'create', { title: 'Fix it' }))[0], 200);
    assert.match((await f.act('questions router', 'done', { work: 'W-1', head: 'abc1234' }))[1].error, /may not done/);
    assert.match((await f.act('stranger', 'create', { title: 'x' }))[1].error, /not a factory seat/);
    assert.equal((await f.act('local-head', 'create', { title: 'x' }, {}))[0], 403, 'no x-factory header, no write');
    assert.equal(Object.keys(f.store.state.work).length, 1);
  } finally { f.close(); }
});

test('the router sends an answer on and sets the owner; the owner finds it in its inbox and acks it', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Unowned work' });
    await f.act(S1, 'ask', { title: 'Which way?', options: [{ key: 'a', text: 'this' }], work: 'W-1', wwbd: 'no passage applies' });
    assert.equal((await f.act('local-head', 'answer', { id: 'TB-1', choice: 'a' }))[0], 200);
    const [code] = await f.act('questions router', 'route', { id: 'TB-1', to: S1, setOwner: true, note: 'stream 1 asked' });
    assert.equal(code, 200);
    assert.deepEqual([f.store.state.work['W-1'].owner, f.store.state.work['W-1'].stream], [S1, S1]);
    assert.match((await f.act('questions router', 'message', { to: S1, text: 'x' }))[1].error, /may not message/);
    await f.act('triage board worker', 'message', { to: S1, work: 'W-1', text: 'TB-1 is yours' });
    const [m] = await f.inbox(S1);
    assert.equal(m.text, 'TB-1 is yours');
    assert.match((await f.act('local-head', 'ack', { ref: m.id }))[1].error, /only that seat acks it/);
    assert.equal((await f.act(S1, 'ack', { ref: m.id }))[0], 200);
    assert.deepEqual(await f.inbox(S1), []);
  } finally { f.close(); }
});

test("acking a request also closes the stream's inbox message about it", async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Queue me' });
    f.store.appendAll([{ kind: 'update', target: 'W-1', payload: { owner: S1, stream: S1 } }, { kind: 'event', target: 'W-1', payload: { type: 'transition', to: 'ready' } }, { kind: 'event', target: 'W-1', payload: { type: 'transition', to: 'queued' } }], { now: 'n', by: 'test' });
    const r = f.store.state.work['W-1'].requests.at(-1);
    f.store.append({ kind: 'message', payload: { to: S1, work: 'W-1', about: { requests: `W-1/${r.id}` }, text: 'go' } }, { now: 'n', by: 'board' });
    assert.equal((await f.inbox(S1)).length, 1);
    assert.equal((await f.act(S1, 'ack', { ref: `W-1/${r.id}`, outcome: 'received' }))[0], 200);
    assert.deepEqual(await f.inbox(S1), []);
    assert.equal(f.store.state.work['W-1'].requests.at(-1).ack.outcome, 'received');
  } finally { f.close(); }
});

async function serveWith(opts) {
  const store = openStore(':memory:', { supervisors: [S1] });
  const server = http.createServer(createApi({ store, config, now: () => '2026-10-30T20:00:00.000Z', ...opts }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const act = async (seat, action, args) => { const r = await fetch(`${base}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': seat, 'x-factory': '1' }, body: JSON.stringify({ action, args }) }); return [r.status, await r.json()]; };
  return { store, act, base, close: () => server.close() };
}
const started = f => f.store.appendAll([
  { kind: 'create', payload: { title: 'Build it', links: { pr: PRURL } } }, { kind: 'update', target: 'W-1', payload: { owner: S1, stream: S1 } },
  ...['ready', 'queued'].map(to => ({ kind: 'event', target: 'W-1', payload: { type: 'transition', to } })),
  { kind: 'event', target: 'W-1', payload: { type: 'assign', assignmentId: 'R2', kind: 'implementation', status: 'started', owner: S1, evidence: 'brief' } },
], { now: 'n', by: 'test' });
const PRURL = 'https://github.com/acme-org/app/pull/1';
const REPORT = { changed: 'c', proven: 'p', unverified: 'nothing', risk: 'none' };

test('done is checked against a fresh GitHub read of the PR head', async () => {
  const f = await serveWith({ readPr: async url => ({ url, head: 'bbb2222', state: 'OPEN', isDraft: true }) });
  try {
    started(f);
    const a = f.store.state.work['W-1'].assignments.find(x => x.status === 'started');
    const [code, body] = await f.act(S1, 'done', { work: 'W-1', assignmentId: a.id, expectedVersion: a.version, head: 'aaa1111', report: REPORT });
    assert.equal(code, 400); assert.match(body.error, /GitHub shows bbb2222/);
    assert.equal((await f.act(S1, 'done', { work: 'W-1', assignmentId: a.id, expectedVersion: a.version, head: 'bbb2222', report: REPORT }))[0], 200);
  } finally { f.close(); }
});

test('create records the calling seat as the source and never a poller source or a later phase', async () => {
  const f = await serveWith({});
  try {
    await f.act('local-head', 'create', { title: 'x', source: { type: 'teamwork', key: 'tw-1' }, phase: 'implementation' });
    const w = f.store.state.work['W-1'];
    assert.deepEqual([w.source, w.phase], [{ type: 'agent', by: 'local-head' }, 'intake']);
    await f.act('local-head', 'create', { title: 'y', phase: 'proposed' });
    assert.equal(f.store.state.work['W-2'].phase, 'proposed');
  } finally { f.close(); }
});

test('a retried action with the same eventId is applied once', async () => {
  const f = await serveWith({});
  try {
    await f.act('local-head', 'create', { title: 'x', eventId: 'e-1' });
    await f.act('local-head', 'create', { title: 'x', eventId: 'e-1' });
    assert.equal(Object.keys(f.store.state.work).length, 1);
  } finally { f.close(); }
});

test('an approval wait is checked against a fresh GitHub read: draft or moved PRs are refused', async () => {
  let remote = { url: PRURL, head: 'ccc3333', state: 'OPEN', isDraft: true };
  const f = await serveWith({ readPr: async () => remote });
  try {
    f.store.appendAll([{ kind: 'create', payload: { title: 'Ready PR', links: { pr: PRURL } } }, { kind: 'event', target: 'W-1', payload: { type: 'head', sha: 'ccc3333' } }], { now: 'n', by: 'test' });
    const waiver = { by: 'Alex', reason: 'already marked ready', authorization: 'standing waiver 2026-10-27' };
    const wait = () => f.act(S1, 'await_approval', { work: 'W-1', head: 'ccc3333', evidence: 'gh pr view', waiver });
    assert.match((await wait())[1].error, /open and ready/);
    remote = { ...remote, isDraft: false, head: 'ddd4444' };
    assert.match((await wait())[1].error, /current GitHub commit/);
    remote = { ...remote, head: 'ccc3333' };
    assert.equal((await wait())[0], 200);
    assert.equal(f.store.state.work['W-1'].phase, 'awaiting_human_approval');
    assert.match((await f.act('local-head', 'await_approval', { work: 'W-1' }))[1].error, /may not await_approval/);
  } finally { f.close(); }
});

test('create cannot set correlation or ownership fields', async () => {
  const f = await serveWith({});
  try {
    await f.act('board lead', 'create', { title: 'x', aliases: ['app-9000'], owner: S1, parent: 'W-9', links: { pr: PRURL, source: 'https://x' } });
    const w = f.store.state.work['W-1'];
    assert.deepEqual([w.aliases, w.owner, w.parent, w.links], [[], null, null, { source: 'https://x' }]);
  } finally { f.close(); }
});

test('only the seat an answer was routed to acknowledges it', async () => {
  const S2 = 'sup: stream-2';
  const f = await serveWith({});
  try {
    f.store.appendAll([{ kind: 'ask', payload: { title: 'Q', options: [{ key: 'a', text: 'a' }] } }, { kind: 'answer', target: 'DQ-1', payload: { choice: 'a' } }, { kind: 'route', target: 'DQ-1', payload: { to: S1 } }], { now: 'n', by: 'test' });
    config.routing.supervisors[S2] = {};
    assert.match((await f.act(S2, 'ack', { ref: 'DQ-1', outcome: 'done' }))[1].error, /routed to sup: stream-1/);
    assert.equal((await f.act(S1, 'ack', { ref: 'DQ-1', outcome: 'done' }))[0], 200);
  } finally { delete config.routing.supervisors[S2]; f.close(); }
});

test('the page and board view are served; a read-only factory refuses writes', async () => {
  const f = await serveWith({ readOnly: true, config: { ...config, buckets: { order: ['untriaged'], labels: {} } } });
  try {
    f.store.append({ kind: 'create', payload: { title: 'Seen' } }, { now: 'n', by: 'test' });
    assert.equal((await f.act('local-head', 'create', { title: 'x' }))[0], 405);
    const base = f.base;
    assert.match(await (await fetch(`${base}/`)).text(), /<title>Software Factory<\/title>/);
    const b = await (await fetch(`${base}/api/board`)).json();
    assert.deepEqual([b.mode, b.cards.map(c => c.title)], ['shadow (read-only)', ['Seen']]);
  } finally { f.close(); }
});

test("prioritize marks a record as Alex's priority and clears it back to the default", async () => {
  const f = await serveWith({ config: { ...config, roles: { ...config.roles, 'triage board worker': 'factory-developer' } } });
  try {
    await f.act('triage board worker', 'create', { title: 'Urgent fix' });
    await f.act('triage board worker', 'prioritize', { work: 'W-1' });
    assert.equal(f.store.state.work['W-1'].priority, 1);
    await f.act('triage board worker', 'prioritize', { work: 'W-1', on: false });
    assert.equal(f.store.state.work['W-1'].priority, 3);
    assert.match((await f.act('board lead', 'prioritize', { work: 'W-1' }))[1].error, /may not prioritize/);
  } finally { f.close(); }
});

test("a review at a head GitHub already shows but the board hasn't polled yet records that head first (W-231)", async () => {
  const remote = { url: PRURL, head: 'aaa1111', state: 'OPEN', isDraft: true };
  const f = await serveWith({ readPr: async () => remote });
  try {
    started(f);
    const a = f.store.state.work['W-1'].assignments.find(x => x.status === 'started');
    assert.equal((await f.act(S1, 'done', { work: 'W-1', assignmentId: a.id, expectedVersion: a.version, head: 'aaa1111', report: REPORT }))[0], 200);
    remote.head = 'bbb2222';
    const [bad, err] = await f.act(S1, 'review', { work: 'W-1', head: 'ccc3333', result: 'clean', by: 'sbx: s1 internal-review' });
    assert.equal(bad, 400); assert.match(err.error, /current head/);
    assert.equal((await f.act(S1, 'review', { work: 'W-1', head: 'bbb2222', result: 'clean', by: 'sbx: s1 internal-review' }))[0], 200);
    const w = f.store.state.work['W-1'];
    assert.deepEqual([w.head, w.reviews.at(-1).head], ['bbb2222', 'bbb2222']);
  } finally { f.close(); }
});

test('a record whose PR Alex closed resolves only once GitHub shows the PR closed (W-124: TB-126 a)', async () => {
  const remote = { url: PRURL, head: 'aaa1111', state: 'OPEN', isDraft: true };
  const f = await serveWith({ readPr: async () => remote });
  try {
    started(f);
    const [bad, err] = await f.act('triage board worker', 'resolve', { work: 'W-1', note: 'Alex closed the PR (TB-126 a)' });
    assert.equal(bad, 400); assert.match(err.error, /ready gate/);
    remote.state = 'CLOSED';
    assert.equal((await f.act('triage board worker', 'resolve', { work: 'W-1', note: 'Alex closed the PR (TB-126 a)' }))[0], 200);
    assert.equal(f.store.state.work['W-1'].phase, 'done');
  } finally { f.close(); }
});

test('ask refuses a second open question on a record unless marked distinct, and the asker can withdraw its own (W-274: TB-176/TB-177)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Fix it' });
    const q = { title: 'Which rule?', promptedBy: 'review', work: 'W-1', wwbd: 'no passage applies' };
    assert.equal((await f.act(S1, 'ask', q))[0], 200);
    const [code, body] = await f.act('board lead', 'ask', q);
    assert.equal(code, 409);
    assert.match(body.error, /TB-1 .*Which rule/);
    assert.equal((await f.act('board lead', 'ask', { ...q, distinct: true }))[0], 200);
    assert.match((await f.act(S1, 'ask', { withdraw: 'TB-2', note: 'dup' }))[1].error, /only questions it asked/);
    assert.equal((await f.act('board lead', 'ask', { withdraw: 'TB-2', note: 'duplicate of TB-1' }))[0], 200);
    assert.equal(f.store.state.questions['TB-2'].status, 'superseded');
  } finally { f.close(); }
});

test('the server serves each seat its current tool table', async () => {
  const f = await serveWith({});
  try {
    const tools = await (await fetch(`${f.base}/api/tools`, { headers: { 'x-seat': 'questions router' } })).json();
    assert.deepEqual(tools.map(t => t.name).sort(), ['ack', 'checkpoints', 'create', 'deliverables', 'inbox', 'message', 'questions', 'read', 'route', 'set_owner']);
    assert.ok(tools.every(t => t.inputSchema?.type === 'object'));
  } finally { f.close(); }
});

test('a question is added to with ask amend: its asker or the board lead appends a note; a closed one refuses', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Fix it' });
    const q = { title: 'Which rule?', promptedBy: 'review', work: 'W-1', wwbd: 'no passage applies' };
    await f.act(S1, 'ask', q);
    assert.match((await f.act('local-head', 'ask', q))[1].error, /amend: TB-1/, 'the 409 names how to add to it');
    assert.equal((await f.act(S1, 'ask', { amend: 'TB-1', note: 'Reviewer also asked about B.' }))[0], 200);
    assert.equal((await f.act('board lead', 'ask', { amend: 'TB-1', note: 'Same as W-9.' }))[0], 200);
    assert.match((await f.act('local-head', 'ask', { amend: 'TB-1', note: 'x' }))[1].error, /only questions it asked/);
    assert.deepEqual(f.store.state.questions['TB-1'].amendments.map(a => [a.note, a.by]), [['Reviewer also asked about B.', S1], ['Same as W-9.', 'board lead']]);
    assert.equal(f.store.state.questions['TB-1'].status, 'open');
    await f.act(S1, 'ask', { withdraw: 'TB-1', note: 'settled' });
    assert.match((await f.act(S1, 'ask', { amend: 'TB-1', note: 'late' }))[1].error, /not open/);
    assert.deepEqual(f.store.replay().questions, f.store.state.questions, 'replay rebuilds the amendments');
  } finally { f.close(); }
});

test("code work is recorded done only with the Definition of Done's exit report, which lands on the record", async () => {
  const f = await serveWith({ readPr: async url => ({ url, head: 'bbb2222', state: 'OPEN', isDraft: true }) });
  try {
    started(f);
    const a = f.store.state.work['W-1'].assignments.find(x => x.status === 'started');
    const base = { work: 'W-1', assignmentId: a.id, expectedVersion: a.version, head: 'bbb2222' };
    const [code, body] = await f.act(S1, 'done', base);
    assert.equal(code, 400); assert.match(body.error, /exit report.*DEFINITION_OF_DONE/s);
    const report = { changed: 'guarded the export', proven: 'spec red then green', unverified: 'large-tenant timing', risk: 'none known' };
    assert.equal((await f.act(S1, 'done', { ...base, report }))[0], 200);
    assert.match(f.store.state.work['W-1'].updates.at(-1).text, /^Exit report.*Unverified: large-tenant timing/s);
  } finally { f.close(); }
});

test('parking a record in intake needs a release condition, a review date or a deferral, unless it is already held (W-317 phase 4)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Parked' });
    const [code, body] = await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'nothing for now' });
    assert.equal(code, 409); assert.match(body.error, /untilMerged.*untilAnswered.*reviewBy.*deferredTo/s);
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'n', untilMerged: '#5' }))[0], 200);
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'still held' }))[0], 200, 'already held: a re-triage note needs nothing new');
  } finally { f.close(); }
});

test('a re-triage that releases the last hold must say what holds it next, and a reviewer must be a real seat (review of e651cea)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Parked' });
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'n', reviewBy: '2026-11-01', reviewer: 'board lead' }))[0], 200);
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'n', releaseHold: 'review by 2026-11-01 (board lead)' }))[0], 409, 'releasing the only hold leaves nothing to release it');
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'n', releaseHold: 'review by 2026-11-01 (board lead)', reviewBy: '2026-11-20', reviewer: 'board lead' }))[0], 200);
    const [code, body] = await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'n', reviewBy: '2026-11-20', reviewer: 'product' });
    assert.equal(code, 409); assert.match(body.error, /reviewer/);
  } finally { f.close(); }
});

test('a ready triage settles the record\'s own review-by hold, so the record dispatches (W-539)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Parked' });
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'n', reviewBy: '2026-11-01', reviewer: 'board lead', untilMerged: '#5' }))[0], 200);
    const [code, body] = await f.act('board lead', 'triage', { work: 'W-1', bucket: 'ready', model: 'default', effort: 'default', note: 'reviewed: go', support: true });
    assert.equal(code, 200, JSON.stringify(body));
    assert.deepEqual(f.store.state.work['W-1'].externalDeps.map(d => d.text), ['#5 merges'], 'the review hold goes; a hold with its own release stays');
  } finally { f.close(); }
});

test('a ready triage settles a deferral to product, since the call it waited on is made (W-1368: W-1031 held its review a week after Alex chose b)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Product call' });
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'n', deferredTo: 'product', untilMerged: '#5' }))[0], 200);
    const [code, body] = await f.act('board lead', 'triage', { work: 'W-1', bucket: 'ready', model: 'default', effort: 'default', note: 'Alex: b', support: true });
    assert.equal(code, 200, JSON.stringify(body));
    assert.deepEqual(f.store.state.work['W-1'].externalDeps.map(d => d.text), ['#5 merges'], 'the deferral goes; a hold with its own release stays');
  } finally { f.close(); }
});

test("a record-level wait on Alex is refused while the record has an open question: block on the TB-n, which clears when he answers (W-365: W-271, TB-214)", async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Narrowing' });
    f.store.state.questions['TB-214'] = { status: 'open', work: 'W-1', title: 'narrowing-only vs own_ids?' };
    const [code, body] = await f.act(S1, 'progress', { work: 'W-1', waitingOn: 'Alex: pick narrowing-only vs own_ids', actor: 'alex', text: 'HELD' });
    assert.equal(code, 409); assert.match(body.error, /TB-214/);
    assert.equal((await f.act(S1, 'progress', { work: 'W-1', waitingOn: 'product sign-off', actor: 'other', text: 'x' }))[0], 200, 'a wait on someone else is fine');
    f.store.state.questions['TB-214'].status = 'answered';
    assert.equal((await f.act(S1, 'progress', { work: 'W-1', waitingOn: 'Alex runs the migration script', actor: 'alex', text: 'x' }))[0], 200, 'with no open question, a manual action of Alex is fine');
  } finally { f.close(); }
});

test('done replacesPr must name the PR the record carries (W-371)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'ACME' });
    f.store.state.work['W-1'].links.pr = 'https://github.com/acme-org/app/pull/1';
    const [code, body] = await f.act(S1, 'done', { work: 'W-1', pr: 'https://github.com/acme-org/app/pull/3', replacesPr: 'https://github.com/acme-org/app/pull/2', head: 'abc1234' });
    assert.equal(code, 409); assert.match(body.error, /pull\/1/);
  } finally { f.close(); }
});

test("a finished record whose own PR GitHub shows closed unmerged can be closed by triage, freeing its stream (W-378: W-288, #8642 closed, work carried by W-271's #8635)", async () => {
  const PR = 'https://github.com/acme-org/app/pull/8642';
  let state = 'OPEN';
  const f = await serveWith({ readPr: async url => ({ url, head: 'aaa1111', state, isDraft: false }) });
  try {
    await f.act('local-head', 'create', { title: 'Narrowing' });
    await f.act('local-head', 'create', { title: 'Port' });
    f.store.state.work['W-1'].links.pr = PR;
    f.store.state.work['W-1'].assignments = [{ id: 'R1', kind: 'implementation', status: 'done', version: 2 }, { id: 'R5', kind: 'fixes', status: 'cancelled', version: 2 }];
    f.store.state.work['W-1'].phase = 'awaiting_human_approval';
    const close = () => f.act('board lead', 'triage', { work: 'W-1', bucket: 'close', reason: 'duplicate', of: 'W-2', note: 'shipped in #8635' });
    assert.notEqual((await close())[0], 200, 'PR still open: refused');
    state = 'CLOSED';
    assert.equal((await close())[0], 200);
    assert.equal(f.store.state.work['W-1'].phase, 'cancelled');
  } finally { f.close(); }
});

test("a second fixes assignment on a PR another record is already fixing is refused (W-377: #8363 queued on two streams)", async () => {
  const f = await serve();
  try {
    const PR = 'https://github.com/acme-org/app/pull/8363';
    await f.act('local-head', 'create', { title: 'W-76 shape' }); await f.act('local-head', 'create', { title: 'W-152 shape' });
    for (const id of ['W-1', 'W-2']) f.store.state.work[id].links.pr = PR;
    f.store.state.work['W-1'].assignments = [{ id: 'R1', kind: 'fixes', status: 'started', owner: S1, version: 1 }];
    const [code, body] = await f.act('board lead', 'assign', { work: 'W-2', assignmentId: 'R2', kind: 'fixes', status: 'queued', owner: 'sup: stream-2', evidence: 'conflict' });
    assert.equal(code, 409); assert.match(body.error, /W-1 R1/);
  } finally { f.close(); }
});

test('the page loads its markdown libraries from the factory itself, never a CDN, and only known vendor files are served', async () => {
  const f = await serve();
  try {
    const { readFileSync } = await import('node:fs');
    const page = readFileSync(new URL('../views/index.html', import.meta.url), 'utf8');
    assert.doesNotMatch(page, /<script src="https?:/, 'no CDN scripts: the dashboard works offline');
    const base = `http://127.0.0.1:${f.port}`;
    for (const src of page.match(/<script src="([^"]+)"/g).map(x => x.slice(13, -1))) assert.equal((await fetch(base + src)).status, 200, src);
    assert.equal((await fetch(`${base}/vendor/../core/api.mjs`)).status, 404);
  } finally { f.close(); }
});

test("a message goes only to a seat that can read and ack it; the agent unblocker can (W-414)", async () => {
  const f = await serve();
  try {
    const [code, body] = await f.act('board lead', 'message', { to: 'stranger pane', text: 'hello' });
    assert.equal(code, 409, JSON.stringify(body));
    assert.match(body.error, /can't read or ack/);
    const { ROLES } = await import('../core/capabilities.mjs');
    assert.deepEqual(ROLES['agent-unblocker'], ['read', 'ack', 'message']);
    const live = JSON.parse((await import('node:fs')).readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
    assert.equal(live.roles['agent-unblocker'], 'agent-unblocker');
    assert.equal((await f.act('board lead', 'message', { to: S1, text: 'hi' }))[0], 200);
  } finally { f.close(); }
});

test('a review discovery claimed as pre-existing on main must show the faulty code on origin/main, which the factory checks (W-435: W-434 came from the PR itself)', async () => {
  const store = openStore(':memory:', { supervisors: [S1] });
  store.append({ kind: 'create', payload: { title: 'Phase 10', stream: S1 } }, { now: '2026-11-12T00:00:00.000Z', by: 'test' });
  const seen = [];
  const onMain = async (repo, m) => { seen.push([repo, m.sha, m.path]); return m.code === 'reject_terminated(worker)'; };
  const server = http.createServer(createApi({ store, config, onMain, now: () => '2026-11-12T00:30:00.000Z' }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const act = async args => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': S1, 'x-factory': '1' }, body: JSON.stringify({ action: 'progress', args: { work: 'W-1', ...args } }) }); return [r.status, await r.json()]; };
  try {
    const d = { discovery: 'Terminated-today workers keep their seats', text: 'Pre-existing since phase 9 on main.' };
    let [code, body] = await act(d);
    assert.equal(code, 409); assert.match(body.error, /onMain/);
    [code, body] = await act({ ...d, onMain: { sha: 'a5b21fd', path: 'app/adp_workers_adapter.rb', code: 'worker_section_for(w)' } });
    assert.equal(code, 409, 'the quoted code is not on main at that sha'); assert.match(body.error, /isn't on origin\/main/);
    assert.equal((await act({ ...d, onMain: { sha: 'a5b21fd', path: 'app/adp_workers_adapter.rb', code: 'reject_terminated(worker)' } }))[0], 200);
    assert.equal((await act({ discovery: 'A new edge case', text: 'Found while testing.' }))[0], 200, 'a discovery that claims nothing about main needs no proof');
    assert.deepEqual(seen[0], [(await import('../core/work.mjs')).DEFAULT_REPO, 'a5b21fd', 'app/adp_workers_adapter.rb']);
  } finally { server.close(); }
});

test('a fixes round is recorded done without a same-class line per reviewer finding (W-817 softens W-596)', async () => {
  const f = await serveWith({ readPr: async url => ({ url, head: 'bbb2222', state: 'OPEN', isDraft: true }) });
  try {
    started(f);
    const w = f.store.state.work['W-1'], a = w.assignments.find(x => x.status === 'started');
    a.kind = 'fixes';
    w.findings = [{ id: 'F1', status: 'open', reviewHead: 'aaa1111', text: 'Ability per row' }];
    const report = { changed: 'c', proven: 'p', unverified: 'nothing', risk: 'low' };
    assert.equal((await f.act(S1, 'done', { work: 'W-1', assignmentId: a.id, expectedVersion: a.version, head: 'bbb2222', report }))[0], 200);
  } finally { f.close(); }
});

test('an exit report is kept as a structured record of its run, and still reads as the same note (evolution phase 1, step 1)', async () => {
  const f = await serveWith({ readPr: async url => ({ url, head: 'bbb2222', state: 'OPEN', isDraft: true }) });
  try {
    started(f);
    const a = f.store.state.work['W-1'].assignments.find(x => x.status === 'started');
    const report = { changed: 'guarded the export', proven: 'spec red then green', unverified: 'large-tenant timing', risk: 'none known' };
    assert.equal((await f.act(S1, 'done', { work: 'W-1', assignmentId: a.id, expectedVersion: a.version, head: 'bbb2222', report }))[0], 200);
    const w = f.store.state.work['W-1'];
    assert.equal(w.reports.length, 1);
    const r = w.reports[0];
    assert.deepEqual(r.run, { work: 'W-1', assignment: a.id, version: a.version, attempt: 1 });
    assert.deepEqual([r.changed, r.proven, r.unverified, r.risk, r.head], [report.changed, report.proven, report.unverified, report.risk, 'bbb2222']);
    assert.equal(w.updates.filter(u => /^Exit report\./.test(u.text)).at(-1).text, 'Exit report. Changed: guarded the export Proven: spec red then green Unverified: large-tenant timing Risk: none known', 'old readers see the same note');
    assert.deepEqual(f.store.replay().work['W-1'].reports, w.reports, 'replay rebuilds it');
  } finally { f.close(); }
});

test("a worker's note naming its assignment lands first time, as a note; the stage stays the supervisor's (W-477: W-86 R8)", async () => {
  const store = openStore(':memory:', { supervisors: [S1] });
  const server = http.createServer(createApi({ store, config: { ...config, routing: { supervisors: { [S1]: { worker: 'sbx: stream-1' } } } }, now: () => '2026-11-13T18:25:00.000Z' }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const act = async args => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': 'sbx: stream-1', 'x-factory': '1' }, body: JSON.stringify({ action: 'progress', args: { work: 'W-1', ...args } }) }); return [r.status, await r.json()]; };
  try {
    started({ store });
    const [code, body] = await act({ assignmentId: 'R2', expectedVersion: 1, stage: 'blocked', waitingOn: 'TB-9', text: 'specs green, pushing' });
    assert.equal(code, 200, JSON.stringify(body));
    const w = store.state.work['W-1'];
    assert.equal(w.assignments[0].status, 'started', 'only the supervisor records stages');
    assert.ok(!w.waitingOn, 'a worker note never parks the record');
    assert.match(w.updates.at(-1).text, /R2.*blocked.*TB-9.*specs green, pushing/);
  } finally { server.close(); }
});

test('the projects page and its data are served; the data comes from the latest planning, Teamwork and GitHub reads (Alex 11-16)', async () => {
  const view = { projects: [{ slug: 'p1', progress: { done: 1, total: 2 } }], loose: [], readAt: '2026-11-16T18:00:00.000Z' };
  const f = await serveWith({ observed: () => ({ projects: () => view }) });
  try {
    assert.deepEqual(await (await fetch(`${f.base}/api/projects`)).json(), view);
    const page = await fetch(`${f.base}/projects`);
    assert.equal(page.status, 200); assert.match(await page.text(), /\/api\/projects/);
  } finally { f.close(); }
});

test("local-head takes any board action when it carries Alex's verbatim words, and the record shows them; without them its limits stand (W-503)", async () => {
  const f = await serveWith({});
  try {
    assert.equal((await f.act('local-head', 'create', { title: 'Old idea' }))[0], 200);
    const [refused, why] = await f.act('local-head', 'progress', { work: 'W-1', text: 'parked', waitingOn: 'Alex', actor: 'alex', stage: 'blocked' });
    assert.equal(refused, 403, JSON.stringify(why));
    assert.equal((await f.act('local-head', 'withdraw', { work: 'W-1', note: 'not needed' }))[0], 403);
    const quote = 'withdraw W-1, we dropped that idea';
    const [ok, body] = await f.act('local-head', 'withdraw', { work: 'W-1', note: 'not needed', alexAsked: quote });
    assert.equal(ok, 200, JSON.stringify(body));
    const w = f.store.state.work['W-1'];
    assert.equal(w.phase, 'cancelled');
    assert.ok(w.updates.some(u => u.by === 'local-head' && u.text === `On Alex's word: "${quote}"`), JSON.stringify(w.updates.map(u => u.text)));
    assert.equal((await f.act('local-head', 'resolve_thread', { work: 'W-1', alexAsked: '   ' }))[0], 403, 'blank words are no words');
  } finally { f.close(); }
});

test("local-head's tools offer every board action, each with a field for Alex's words (W-503)", async () => {
  const { toolsFor } = await import('../mcp/server.mjs');
  const tools = toolsFor('local-head');
  assert.ok(tools.some(t => t.name === 'cancel') && tools.some(t => t.name === 'resolve_thread'));
  assert.ok(tools.filter(t => !['inbox', 'read', 'questions', 'checkpoints', 'deliverables'].includes(t.name)).every(t => t.inputSchema.properties.alexAsked), 'every action tool takes alexAsked');
  // drop carries Alex's verbatim words from any seat that holds it (W-771); no other factory-lead tool speaks for him.
  assert.ok(!toolsFor('factory-lead').some(t => t.name !== 'drop' && t.inputSchema.properties.alexAsked), 'only local-head speaks for Alex');
});

test("a discovery citing a file that isn't on origin/main is the PR's own code: it is filed inScope, not split out as new work (W-509: W-507, W-508)", async () => {
  const f = await serveWith({ onMainFile: async (repo, path) => path === 'app/models/position.rb' });
  try {
    assert.equal((await f.act('local-head', 'create', { title: 'Mutation tester' }))[0], 200);
    f.store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: 'https://github.com/acme-org/app/pull/8283', branch: 'alex/mutation-tester' } } }, { now: '2026-11-16T20:00:00.000Z', by: 'test' });
    const [code, body] = await f.act('triage board worker', 'progress', { work: 'W-1', discovery: 'diff_selector skips renamed files', text: 'lib/mutation_tester/diff_selector.rb:38-41 drops renames' });
    assert.equal(code, 409); assert.match(body.error, /lib\/mutation_tester\/diff_selector\.rb isn't on origin\/main.*inScope: true/s);
    assert.equal((await f.act('triage board worker', 'progress', { work: 'W-1', discovery: 'diff_selector skips renamed files', text: 'lib/mutation_tester/diff_selector.rb:38-41', inScope: true }))[0], 200);
    assert.equal((await f.act('triage board worker', 'progress', { work: 'W-1', discovery: 'Position save is slow', text: 'app/models/position.rb:120 N+1' }))[0], 200, 'code on main is real separate work');
  } finally { f.close(); }
});

test('the queue page and its data are served from the last dispatch plan and busy streams (W-505 follow-up)', async () => {
  const f = await serveWith({ observed: () => ({ queue: [{ id: 'W-1', action: null, reason: 'every stream is busy; waits its turn' }], busy: [[S1, 'W-2']] }) });
  try {
    const d = await (await fetch(`${f.base}/api/queue`)).json();
    assert.deepEqual([d.queue.map(q => q.id), d.streams[0].busyWith], [['W-1'], 'W-2']);
    assert.match(await (await fetch(`${f.base}/queue`)).text(), /\/api\/queue/);
  } finally { f.close(); }
});

test("triage can mark a record as the one tracking a check red on main, so PRs failing that check inherit it (W-510 follow-up: W-513)", async () => {
  const f = await serveWith({});
  try {
    assert.equal((await f.act('local-head', 'create', { title: 'Brakeman SQLi in datasheet_query_support.rb' }))[0], 200);
    f.store.append({ kind: 'update', target: 'W-1', payload: { aliases: ['app-9000'] } }, { now: '2026-11-16T21:00:00.000Z', by: 'test' });
    const [code, body] = await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', note: 'tracks main audit', reviewBy: '2026-11-20', reviewer: 'board lead', repo: 'app', tracksCheck: 'Audit Ruby code and dependencies' });
    assert.equal(code, 200, JSON.stringify(body));
    assert.deepEqual(f.store.state.work['W-1'].aliases, ['app-9000', 'ci:app:Audit Ruby code and dependencies'], 'added, not replaced');
  } finally { f.close(); }
});

test("a worker's discovery with no text is refused even when it names its assignment, so no proposed record is born empty (W-530: W-529 'R2:')", async () => {
  const store = openStore(':memory:', { supervisors: [S1] });
  const server = http.createServer(createApi({ store, config: { ...config, routing: { supervisors: { [S1]: { worker: 'sbx: stream-1' } } } }, now: () => '2026-11-17T19:33:00.000Z' }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const act = async args => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': 'sbx: stream-1', 'x-factory': '1' }, body: JSON.stringify({ action: 'progress', args: { work: 'W-1', ...args } }) }); return [r.status, await r.json()]; };
  try {
    started({ store });
    const [code, body] = await act({ assignmentId: 'R2', discovery: 'Projection stores system_identifier unstripped' });
    assert.equal(code, 400, JSON.stringify(body)); assert.match(body.error, /text/);
    assert.equal(Object.keys(store.state.work).length, 1, 'no record proposed');
    const [ok] = await act({ assignmentId: 'R2', discovery: 'Projection stores system_identifier unstripped', text: 'app/x.rb:12 keeps it' });
    assert.equal(ok, 200);
    assert.match(Object.values(store.state.work).at(-1).objective, /^app\/x\.rb:12 keeps it$/, "the worker's own text, no assignment prefix");
    const [flag, why] = await act({ assignmentId: 'R2', discovery: true, text: 'AutoMatch spec fails for ADP Lyric' });
    assert.equal(flag, 400, 'W-1450: discovery sent as a flag would title the record "true"'); assert.match(why.error, /title/);
    const [quoted] = await act({ assignmentId: 'R2', discovery: 'true', text: 'PTO form time fields have no accessible name' });
    assert.equal(quoted, 400, 'W-1584: the flag quoted as a string titles the record "true" just the same');
  } finally { server.close(); }
});

test('the spec resolution view is served read-only (phase 2 observation)', async () => {
  const view = { counts: { resolved: 1 }, rows: [{ id: 'W-1', status: 'resolved' }] };
  const f = await serveWith({ observed: () => ({ specs: () => view }) });
  try { assert.deepEqual(await (await fetch(`${f.base}/api/specs`)).json(), view); } finally { f.close(); }
});

test('the deliverable inbox: a seat delivers, the dashboard lists it with its record and archives it as Alex', async () => {
  const f = await serve(), base = `http://127.0.0.1:${f.port}`;
  try {
    await f.act('local-head', 'create', { title: 'Look into the gap' });
    await f.act(S1, 'deliver', { work: 'W-1', title: 'Findings', text: '# Gap\nIt is the import.' });
    const { deliverables } = await (await fetch(`${base}/api/deliverables`)).json();
    assert.deepEqual(deliverables.map(d => [d.id, d.title, d.from, d.record?.title, d.archived]), [['D-1', 'Findings', S1, 'Look into the gap', null]]);
    assert.equal((await fetch(`${base}/api/deliverables/archive`, { method: 'POST', body: JSON.stringify({ ids: ['D-1'] }) })).status, 403, 'needs the dashboard header');
    const r = await (await fetch(`${base}/api/deliverables/archive`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1' }, body: JSON.stringify({ ids: ['D-1'], note: 'done with it' }) })).json();
    assert.deepEqual(r.results, [{ id: 'D-1', ok: true }]);
    assert.equal(f.store.state.deliverables['D-1'].archived.by, 'Alex (dashboard)');
  } finally { f.close(); }
});

test('a duplicate close never targets a record already closed or cancelled, so one of the pair stays open (W-576)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'A' });
    await f.act('local-head', 'create', { title: 'B' });
    const [ok] = await f.act('triage board worker', 'absorb', { work: 'W-2', into: 'W-1' });
    assert.equal(ok, 200);
    const [code, body] = await f.act('triage board worker', 'absorb', { work: 'W-1', into: 'W-2' });
    assert.equal(code, 409);
    assert.match(body.error, /W-2 is cancelled/);
    assert.equal(f.store.state.work['W-1'].phase !== 'cancelled', true, 'W-1 stays open');
  } finally { f.close(); }
});

test('an MCP session older than a read tool still gets it: the server answers read tools posted as actions (W-585)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Look into the gap' });
    await f.act(S1, 'deliver', { work: 'W-1', title: 'Findings', text: '# Gap\nIt is the import.' });
    for (const seat of ['local-head', S1]) {
      const [code, list] = await f.act(seat, 'deliverables', { work: 'W-1' });
      assert.equal(code, 200, `${seat}: ${JSON.stringify(list)}`);
      assert.deepEqual(list.map(d => [d.id, d.title, d.chars]), [['D-1', 'Findings', 23]]);
      assert.equal((await f.act(seat, 'deliverables', { id: 'D-1' }))[1].text, '# Gap\nIt is the import.');
      assert.equal((await f.act(seat, 'read', { work: 'W-1' }))[1].title, 'Look into the gap');
    }
    assert.equal((await f.act('some pane', 'deliverables', {}))[0], 403, 'a seat without the tool is refused');
  } finally { f.close(); }
});

// W-594 (#8245 settled its end-date permission model over ~9 human review rounds): design before code.
test('a record flagged for a design check gets its design note asked for, checked in review, and needed before done (W-594)', async () => {
  const f = await serveWith({ readPr: async url => ({ url, head: 'bbb2222', state: 'OPEN', isDraft: true }) });
  try {
    started(f);
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'ready', model: 'default', effort: 'default', note: 'end date reaches GraphQL and exports', designCheck: true }))[0], 200);
    assert.equal(f.store.state.work['W-1'].designCheck, true);
    const { inboxCommands } = await import('../core/inbox.mjs');
    const rec = { ...f.store.state.work['W-1'], phase: 'queued', requests: [{ id: 'R1', type: 'dispatch', ack: null }] };
    const [m] = inboxCommands({ work: { 'W-1': rec }, questions: {}, messages: {}, notifications: {} }, { supervisors: [S1], seats: [] }, null).cmds;
    assert.match(m.payload.text, /Design check \(W-594\).*before any code/);
    const rv = { ...rec, phase: 'review', head: 'h1', requests: [{ id: 'R3', type: 'review', head: 'h1', ack: null }] };
    assert.match(inboxCommands({ work: { 'W-1': rv }, questions: {}, messages: {}, notifications: {} }, { supervisors: [S1], seats: [] }, null).cmds[0].payload.text, /against its design note/);
    const a = f.store.state.work['W-1'].assignments.find(x => x.status === 'started');
    const done = () => f.act(S1, 'done', { work: 'W-1', assignmentId: a.id, expectedVersion: a.version, head: 'bbb2222', report: REPORT });
    const [code, body] = await done();
    assert.equal(code, 400); assert.match(body.error, /design note/);
    await f.act(S1, 'deliver', { work: 'W-1', title: 'Design note: end date permissions', text: '# Surfaces\n…' });
    assert.equal((await done())[0], 200);
  } finally { f.close(); }
});

test("the factory's own Plan project jobs start without Alex's New PR click under the live config, while other agent work still waits (W-778: W-768)", async () => {
  const { needsPrApproval } = await import('../core/work.mjs');
  const live = JSON.parse(readFileSync(new URL('../config.json', import.meta.url))).prApproval;
  const plan = { kind: 'build', repo: 'project-planning', source: { type: 'agent', by: 'factory (projects)', key: 'project:x' } };
  assert.equal(needsPrApproval(plan, live), false);
  assert.equal(needsPrApproval({ ...plan, source: { type: 'agent', by: 'sup: stream-1' } }, live), true);
});

// W-600: W-599 (project-planning) was told at triage it "will wait in Alex's New PRs list", then dispatched 15 s later.
test('the New PRs gate covers every repo but those that commit to main, and triage judges the repo it sets (W-600)', async () => {
  const { needsPrApproval } = await import('../core/work.mjs');
  const gate = { trusted: ['teamwork'], direct: ['teamwork-mini-mcp', 'software-factory'] };
  const rec = repo => ({ kind: 'build', repo, source: { type: 'agent', by: 'sup: stream-1' } });
  assert.equal(needsPrApproval(rec('project-planning'), gate), true, 'a repo nobody listed waits for Alex');
  assert.equal(needsPrApproval(rec(undefined), gate), true, 'built-rails');
  assert.equal(needsPrApproval(rec('teamwork-mini-mcp'), gate), false, 'Alex\'s own tooling commits to main');
  const f = await serveWith({ config: { ...config, prApproval: gate } });
  try {
    await f.act('local-head', 'create', { title: 'Spec drift' });
    await f.act('local-head', 'create', { title: 'Tool tweak' });
    const [code, body] = await f.act('board lead', 'triage', { work: 'W-1', bucket: 'ready', model: 'default', effort: 'default', note: 'n', repo: 'project-planning' });
    assert.equal(code, 409); assert.match(body.error, /New PRs/);
    assert.equal((await f.act('board lead', 'triage', { work: 'W-2', bucket: 'ready', model: 'default', effort: 'default', note: 'n', repo: 'teamwork-mini-mcp' }))[0], 200, 'no proposal asked for work that will not open a PR');
  } finally { f.close(); }
});

test("a scout's discovery citing a Sentry issue another record tracks is refused, naming that record (W-608: W-607 re-filed W-605's BUILT-GWH)", async () => {
  const f = await serveWith({ config: { ...config, scout: { projects: ['built'] } } });
  try {
    f.store.appendAll([
      { kind: 'create', payload: { title: 'BUILT-GWH NoMethodError values for Array', objective: 'https://acme.sentry.io/issues/123/' } },
      { kind: 'create', payload: { title: 'Sentry scout', kind: 'scout', objective: '2. Skip issues the factory already tracks: 123, BUILT-GWH.' } },
    ], { now: 'n', by: 'test' });
    const [code, body] = await f.act('triage board worker', 'progress', { work: 'W-2', discovery: 'BUILT-GWH NoMethodError values in _custom_field_value_input.html.slim:1', text: 'events 40' });
    assert.equal(code, 409); assert.match(body.error, /BUILT-GWH.*W-1/s);
    assert.equal((await f.act('triage board worker', 'progress', { work: 'W-2', discovery: 'Another error', text: 'https://acme.sentry.io/issues/123/ again' }))[0], 409, 'by issue URL too');
    assert.equal((await f.act('triage board worker', 'progress', { work: 'W-2', discovery: 'BUILT-NEW error in x.rb:1', text: 'new' }))[0], 200, 'an untracked issue is filed');
  } finally { f.close(); }
});

test("a deliverable that restates Alex's answer to a TB-n is refused; a report that cites one is delivered (W-614: D-3 restated TB-269)", async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'ADP mapping' });
    await f.act(S1, 'ask', { title: 'Allow it?', options: [{ key: 'a', text: 'allow' }], work: 'W-1', wwbd: 'none' });
    await f.act('local-head', 'answer', { id: 'TB-1', choice: 'a', note: 'I agree that we should allow it and document it' });
    const [code, body] = await f.act(S1, 'deliver', { work: 'W-1', title: 'ADP mapping authority — TB-1 decision', text: '# Authority\nStaff configure mappings.' });
    assert.equal(code, 409); assert.match(body.error, /answer to TB-1\b.*progress note/);
    assert.equal((await f.act(S1, 'deliver', { work: 'W-1', title: 'Mapping audit', text: 'Alex answered TB-1: "I agree that we should allow it and document it". Staff configure…' }))[0], 409, 'quoting the answer');
    assert.equal((await f.act(S1, 'deliver', { work: 'W-1', title: 'Mapping audit findings', text: '# Findings\nThree mappings send compensation (allowed per TB-1).' }))[0], 200);
  } finally { f.close(); }
});

test("a hold until a PR merges is refused when that PR has already merged, so nothing waits on a past event (W-621: W-616 held on #8994)", async () => {
  const merged = 'https://github.com/acme-org/built-rails/pull/8994';
  const f = await serveWith({ config: { ...config, githubOwner: 'acme-org' }, readPr: async url => ({ url, state: url === merged ? 'MERGED' : 'OPEN', mergedAt: url === merged ? '2026-11-20T18:28:30Z' : null }) });
  try {
    await f.act('local-head', 'create', { title: 'Loading rule' });
    const [code, body] = await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', untilMerged: '#8994', note: 'after #8994' });
    assert.equal(code, 409); assert.match(body.error, /#8994 already merged.*2026-11-20T18:28:30Z/);
    assert.equal((await f.act('board lead', 'triage', { work: 'W-1', bucket: 'intake', untilMerged: '#9000', note: 'after #9000' }))[0], 200, 'an open PR holds as before');
  } finally { f.close(); }
});

test("any agent's stream takes an internal review: a Codex stream acks a review request and assigns the review (Alex 12-29, W-1424)", async () => {
  const C = 'sup: stream-2', codex = { ...config, reviewAgent: 'claude', routing: { supervisors: { [S1]: { worker: 'sbx: stream-1' }, [C]: { worker: 'sbx: stream-2', agent: 'codex' } } } };
  const f = await serveWith({ config: codex });
  try {
    f.store.append({ kind: 'import', target: 'work/W-77', payload: { id: 'W-77', title: 'PED', phase: 'rereview', kind: 'build', head: 'aaa1111', owner: C, stream: C, links: {}, assignments: [], requests: [{ id: 'R23', type: 'review', at: 't', by: C, ack: null, head: 'aaa1111' }], updates: [], aliases: [], reviews: [], findings: [], checks: [], criteria: [], related: [] } }, { now: '2026-11-20T21:40:00.000Z', by: 'test' });
    const [code, body] = await f.act(C, 'ack', { ref: 'W-77/R23', outcome: 'received' });
    assert.equal(code, 200, JSON.stringify(body));
    const [c2, b2] = await f.act(C, 'assign', { work: 'W-77', assignmentId: 'R27', kind: 'review', status: 'queued', owner: 'sbx: stream-2', evidence: 'brief ~/plans/w77-review.md' });
    assert.equal(c2, 200, JSON.stringify(b2));
  } finally { f.close(); }
});

test('W-881: triage sizes a stream-bound record before it is queued; a record a role seat owns needs no sizing', async () => {
  const f = await serveWith({});
  try {
    f.store.appendAll([{ kind: 'create', payload: { title: 'Stream work', alexAsked: 'do it (12-07)' } }, { kind: 'create', payload: { title: 'Factory work', alexAsked: 'do it (12-07)' } },
      { kind: 'update', target: 'W-2', payload: { owner: 'triage board worker' } }], { now: 'n', by: 'test' });
    const triage = (work, extra = {}) => f.act('board lead', 'triage', { work, bucket: 'ready', note: 'n', ...extra });
    const [code, body] = await triage('W-1', { effort: 'medium' });
    assert.equal(code, 409); assert.match(body.error, /set model\b/); assert.doesNotMatch(body.error, /model and effort/);
    assert.equal((await triage('W-1', { model: 'sonnet', effort: 'medium' }))[0], 200);
    assert.deepEqual([f.store.state.work['W-1'].model, f.store.state.work['W-1'].effort], ['sonnet', 'medium']);
    assert.equal((await triage('W-1'))[0], 200, 'a record already sized keeps its size on a later triage');
    assert.equal((await triage('W-2'))[0], 200);
  } finally { f.close(); }
});

test('W-883: a flake verdict is refused for a test that was also red on an earlier head; red on main still settles it', async () => {
  const f = await serveWith({});
  try {
    f.store.appendAll([{ kind: 'create', payload: { title: 'Calendar fix', links: { pr: PRURL } } }, { kind: 'update', target: 'W-1', payload: { owner: S1, stream: S1 } }], { now: 'n', by: 'test' });
    const T = 'spec/features/calendar_spec.rb::shows one level down', C = 'ci/circleci: feature-tests';
    f.store.state.work['W-1'].head = 'b'.repeat(40);
    f.store.state.work['W-1'].findings = [
      { id: 'F1', text: 'red', status: 'accepted', note: 'flake', reviewHead: null, source: { type: 'ci', head: 'a'.repeat(40), tests: { [C]: [T] } } },
      { id: 'F2', text: 'red', status: 'open', note: null, reviewHead: null, source: { type: 'ci', head: 'b'.repeat(40), tests: { [C]: [T, 'spec/other_spec.rb::other'] } } },
      { id: 'F3', text: 'red', status: 'open', note: null, reviewHead: null, source: { type: 'ci', head: 'b'.repeat(40), tests: { [C]: ['spec/other_spec.rb::other'] } } }];
    const settle = (findingId, note) => f.act(S1, 'settle_finding', { work: 'W-1', findingId, status: 'accepted', note });
    const [code, body] = await settle('F2', `flake: ${T}`);
    assert.equal(code, 409); assert.match(body.error, /also red at aaaaaaa \(F1\)/);
    assert.equal((await settle('F3', 'flake: spec/other_spec.rb::other'))[0], 200, 'a test red only on this head can still be a flake');
    assert.equal((await settle('F2', `red on main: ${T}`))[0], 200);
  } finally { f.close(); }
});

test('W-883: a flake verdict on a CI finding with CircleCI failure messages must quote one', async () => {
  const f = await serveWith({});
  try {
    f.store.appendAll([{ kind: 'create', payload: { title: 'Calendar fix', links: { pr: PRURL } } }, { kind: 'update', target: 'W-1', payload: { owner: S1, stream: S1 } }], { now: 'n', by: 'test' });
    const T = 'spec/features/calendar_spec.rb::shows one level down', M = 'Mysql2::Error: You have an error in your SQL syntax near ORDER BY';
    f.store.state.work['W-1'].findings = [{ id: 'F1', text: 'red', status: 'open', note: null, reviewHead: null, source: { type: 'ci', head: 'b'.repeat(40), tests: { 'ci/circleci: feature-tests': [T] }, messages: { [T]: M } } }];
    const settle = note => f.act(S1, 'settle_finding', { work: 'W-1', findingId: 'F1', status: 'accepted', note });
    const [code, body] = await settle(`flake: ${T} (passed once locally)`);
    assert.equal(code, 409); assert.match(body.error, /failure message/); assert.match(body.error, /You have an error in your SQL syntax/);
    assert.equal((await settle(`flake: ${T}. CircleCI said "Mysql2::Error: You have an error", a timeout on retry`))[0], 200);
  } finally { f.close(); }
});

test('Phase 4: with the scorecard on, an accepted finding can say why it stands (acceptedAs not-a-bug or wont-fix); anything else is refused', async () => {
  const f = await serveWith({ config: { ...config, scorecard: { enabled: true } } });
  try {
    f.store.appendAll([{ kind: 'create', payload: { title: 'Calendar fix', links: { pr: PRURL } } }, { kind: 'update', target: 'W-1', payload: { owner: S1, stream: S1 } }], { now: 'n', by: 'test' });
    f.store.state.work['W-1'].findings = ['F1', 'F2'].map(id => ({ id, text: 'x', status: 'open', note: null, reviewHead: 'a'.repeat(40) }));
    const settle = (findingId, status, acceptedAs) => f.act(S1, 'settle_finding', { work: 'W-1', findingId, status, note: 'why', acceptedAs });
    assert.equal((await settle('F1', 'resolved', 'not-a-bug'))[0], 400);
    assert.equal((await settle('F1', 'accepted', 'meh'))[0], 400);
    assert.equal((await settle('F1', 'accepted', 'not-a-bug'))[0], 200);
    assert.equal(f.store.state.work['W-1'].findings[0].acceptedAs, 'not-a-bug');
    assert.equal((await settle('F1', 'resolved'))[0], 200);
    assert.equal(f.store.state.work['W-1'].findings[0].acceptedAs, undefined, 'settling again drops the old reason');
  } finally { f.close(); }
});

test('Phase 4: with the scorecard off, settle_finding neither offers acceptedAs nor refuses or stores it (Alex 12-09)', async () => {
  const f = await serveWith({ config: { ...config, scorecard: { enabled: false } } });
  try {
    f.store.appendAll([{ kind: 'create', payload: { title: 'Calendar fix', links: { pr: PRURL } } }, { kind: 'update', target: 'W-1', payload: { owner: S1, stream: S1 } }], { now: 'n', by: 'test' });
    f.store.state.work['W-1'].findings = [{ id: 'F1', text: 'x', status: 'open', note: null, reviewHead: 'a'.repeat(40) }];
    const tool = (await (await fetch(`${f.base}/api/tools`, { headers: { 'x-seat': S1 } })).json()).find(t => t.name === 'settle_finding');
    assert.ok(tool && !('acceptedAs' in tool.inputSchema.properties));
    assert.equal((await f.act(S1, 'settle_finding', { work: 'W-1', findingId: 'F1', status: 'resolved', note: 'abc1234', acceptedAs: 'junk' }))[0], 200);
    assert.equal(f.store.state.work['W-1'].findings[0].acceptedAs, undefined);
  } finally { f.close(); }
});

test('Phase 4: /api/scorecard answers only while config.scorecard.enabled is on (Alex 12-09: off until Phases 2 and 3 are tested)', async () => {
  for (const [enabled, want] of [[false, 404], [true, 200]]) {
    const f = await serveWith({ config: { ...config, scorecard: { enabled } } });
    try {
      const r = await fetch(`${f.base}/api/scorecard?since=2026-10-01T00:00:00Z`);
      assert.equal(r.status, want);
      if (enabled) assert.deepEqual(Object.keys(await r.json()), ['since', 'until', 'rows', 'replayable']);
    } finally { f.close(); }
  }
});
