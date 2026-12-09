import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openStore, derivedCtx, supportOf } from '../core/store.mjs';
import { sourceIndex } from '../core/correlate.mjs';
import { createApi } from '../core/api.mjs';
import { signedOff } from '../core/support.mjs';
import { prReadyPreflight } from '../core/work.mjs';
import { mergeCloses, mergeCommands, prKey } from '../core/units.mjs';
import { boardView } from '../views/board.mjs';

const S1 = 'sup: stream-1', NOW = '2026-11-30T20:00:00.000Z', PR = 'https://github.com/builtforteams/built-rails/pull/1';
const config = { roles: { 'local-head': 'local-head', 'board lead': 'factory-lead', 'triage board worker': 'factory-developer' }, routing: { supervisors: { [S1]: {} } } };
const INTAKE = { threadRead: 'Description and comment 6394739 read.', facts: 'One position each.', hypothesis: "Casey: the ADP job title's level." };
const ROOT = { cause: 'The ADP job title row carries the level.', evidence: 'app/x.rb:12; the customer screenshot shows the title row.', unverified: "Kyverna's staged rows.", alternatives: 'Historical assignment: the task says one position.', prodValues: 'none' };
const DETAILS = { intake: INTAKE, 'root-cause': ROOT, ready: {}, confirmed: { evidence: 'Casey on the task after the deploy (link).' } };
const ask = (checkpoint, extra = {}) => ({ title: `${checkpoint} for W-1`, work: 'W-1', wwbd: 'no passage applies', checkpoint, details: DETAILS[checkpoint], distinct: true, ...extra });

async function serve({ support = true } = {}) {
  const store = openStore(':memory:', { supervisors: [S1] });
  const server = http.createServer(createApi({ store, config, now: () => NOW }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const act = async (seat, action, args) => {
    const r = await fetch(`${base}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': seat, 'x-factory': '1' }, body: JSON.stringify({ action, args }) });
    return [r.status, await r.json()];
  };
  /** Ask a checkpoint and have Alex answer it (a signs off, b sends back); returns its TB-n. */
  const sign = async (cp, choice = 'a', extra = {}) => {
    const [code, body] = await act(S1, 'ask', ask(cp, extra));
    assert.equal(code, 200, JSON.stringify(body));
    const id = Object.keys(store.state.questions).at(-1);
    await act('local-head', 'answer', { id, choice });
    return id;
  };
  const head = sha => store.append({ kind: 'observe_head', target: 'W-1', payload: { sha, via: 'github', isDraft: true } }, { now: NOW, by: 'github' });
  await act('local-head', 'create', { title: 'Customer case' });
  store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: PR }, ...(support && { support: true }) } }, { now: NOW, by: 'test' });
  if (support) store.append({ kind: 'event', target: 'W-1', payload: { type: 'support_thread', path: 'data/support-threads/W-1.md', commentIds: ['6394739'], total: 1, hash: 'abc123' } }, { now: NOW, by: 'teamwork' });
  return { store, act, sign, head, close: () => server.close() };
}

test('a checkpoint is asked only on a support record, with every detail Alex signs off and nothing sent outside the factory (W-677)', async () => {
  const plain = await serve({ support: false });
  try { assert.equal((await plain.act(S1, 'ask', ask('intake')))[0], 409); } finally { plain.close(); }
  const f = await serve();
  try {
    const [code, body] = await f.act(S1, 'ask', ask('intake', { details: { threadRead: 'yes' } }));
    assert.equal(code, 400);
    assert.match(body.error, /facts.*hypothesis/);
    assert.match((await f.act(S1, 'ask', ask('intake', { audience: 'product' })))[1].error, /nothing is posted outside/);
    assert.equal((await f.act(S1, 'ask', ask('intake', { options: [{ key: 'z', text: 'ship it' }], recommend: 'z' })))[0], 200);
    const q = f.store.state.questions['SO-1'];
    assert.equal(q.checkpoint, 'intake');
    assert.deepEqual(q.details, INTAKE);
    assert.deepEqual(q.options.map(o => o.key), ['a', 'b'], 'the factory sets the options, so "a" always means signed off');
    assert.equal(q.recommend, null, 'the factory never recommends signing its own checkpoint');
    assert.match((await f.act('local-head', 'answer', { id: 'SO-1', choice: 'rec' }))[1].error, /only Alex's own choice/);
  } finally { f.close(); }
});

test("checkpoints come in Alex's order: root cause after intake, ready after both (W-677)", async () => {
  const f = await serve();
  try {
    assert.match((await f.act(S1, 'ask', ask('root-cause')))[1].error, /after Alex signs off intake/);
    await f.sign('intake');
    f.head('abc1234def');
    assert.match((await f.act(S1, 'ask', ask('ready')))[1].error, /after Alex signs off root-cause/);
    await f.sign('root-cause');
    await f.sign('ready');
  } finally { f.close(); }
});

test('a checkpoint counts only once Alex signs it off: sent back, withdrawn or asked at another head never passes (W-677)', async () => {
  const f = await serve();
  try {
    await f.sign('intake', 'b');
    assert.equal(signedOff(f.store.state, 'W-1', 'intake'), false, 'sent back');
    await f.act(S1, 'ask', ask('intake'));
    await f.act(S1, 'ask', { withdraw: 'SO-2', note: 'new evidence' });
    assert.equal(signedOff(f.store.state, 'W-1', 'intake'), false, 'withdrawn');
    await f.sign('intake');
    assert.equal(signedOff(f.store.state, 'W-1', 'intake'), true);
    assert.equal(signedOff(f.store.state, 'W-1', 'root-cause'), false, 'each checkpoint is signed on its own');
    await f.sign('root-cause');
    f.head('abc1234');
    await f.sign('ready');
    assert.equal(signedOff(f.store.state, 'W-1', 'ready', { head: 'abc1234def5678' }), true, 'the same commit, at full length');
    assert.equal(signedOff(f.store.state, 'W-1', 'ready', { head: 'fff9999' }), false, 'a new head needs a new sign-off');
  } finally { f.close(); }
});

test('a support PR is marked ready only after Alex signs off intake, root cause and ready at its head; other records are untouched (W-677)', async () => {
  const gated = f => prReadyPreflight(f.store.state.work['W-1'], null, derivedCtx(f.store.state, 'W-1')).some(r => /W-677/.test(r));
  const plain = await serve({ support: false });
  try { plain.head('abc1234'); assert.equal(gated(plain), false); } finally { plain.close(); }
  const f = await serve();
  try {
    f.head('abc1234');
    assert.equal(gated(f), true);
    await f.sign('intake');
    await f.sign('root-cause');
    assert.equal(gated(f), true, 'diagnosis signed, ready not yet');
    await f.sign('ready');
    assert.equal(gated(f), false);
    f.head('def5678');
    assert.equal(gated(f), true, 'a fixes push after the sign-off needs a new one');
  } finally { f.close(); }
});

test('a fix round on support work is refused until Alex signs off intake and root cause, however it is assigned (W-677)', async () => {
  const f = await serve();
  const fix = kind => f.act('board lead', 'assign', { work: 'W-1', assignmentId: 'R2', kind, status: 'queued', owner: S1, evidence: 'brief' });
  try {
    assert.equal((await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R1', kind: 'discovery', status: 'started', owner: S1, evidence: 'brief' }))[0], 200, 'diagnosis may start at once');
    const [code, body] = await fix('implementation');
    assert.equal(code, 409);
    assert.match(body.error, /intake and root-cause/);
    assert.equal((await fix('fixes'))[0], 409, 'nor a fixes round');
    await f.sign('intake');
    assert.match((await fix('implementation'))[1].error, /root-cause checkpoint/);
    await f.sign('root-cause');
    assert.equal((await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R2', kind: 'implementation', status: 'queued', owner: S1, evidence: 'brief', supersedes: 'R1', expectedVersion: 1 }))[0], 200);
  } finally { f.close(); }
});

test("a support PR merged from W-677 on stays open until Alex signs off the customer's case is fixed; one merged before closes as before", async () => {
  const merge = (f, { mergedAt, support } = {}) => f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'merged', prs: [{ url: PR, state: 'MERGED', mergedAt }], ...(support !== undefined && { support }) } }, { now: NOW, by: 'poller (merged)' });
  const before = await serve();
  try { merge(before, { mergedAt: '2026-11-20T00:00:00Z' }); assert.equal(before.store.state.work['W-1'].phase, 'done', 'merged before the cutoff, seen after it'); } finally { before.close(); }
  const spun = await serve({ support: false });
  try { merge(spun, { support: true }); assert.equal(spun.store.state.work['W-1'].phase, 'awaiting_confirmation', 'support inherited from the record it came from'); } finally { spun.close(); }
  const f = await serve();
  try {
    merge(f);
    assert.equal(f.store.state.work['W-1'].phase, 'awaiting_confirmation');
    assert.deepEqual(mergeCloses(f.store.state.work, {}, { prState: () => 'MERGED', openQuestions: () => 0, track: () => 'auto' }), [], 'the merge poller does not close it again');
    assert.match(boardView(f.store.state).find(c => c.id === 'W-1').waiting.text, /customer's case is fixed/);
    await f.sign('confirmed', 'b');
    assert.equal(f.store.state.work['W-1'].phase, 'awaiting_confirmation', 'sent back: still open');
    const id = await f.sign('confirmed');
    assert.equal(f.store.state.work['W-1'].phase, 'done');
    assert.equal(f.store.state.work['W-1'].completion.confirmed.question, id);
  } finally { f.close(); }
});

test('shared Teamwork hotfixes reconcile each case and keep each customer confirmation open (W-905)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Second customer case' });
    const { store } = f, ids = ['W-1', 'W-2'];
    for (const id of ids) Object.assign(store.state.work[id], {
      source: { type: 'teamwork', key: `tw-${id.slice(2)}` }, links: { pr: PR }, support: true, phase: 'awaiting_human_approval',
    });
    store.state.work['W-1'].aliases = [prKey(PR)];
    store.state.work['W-1'].related = [{ kind: 'same-work', to: 'W-2' }];
    store.state.work['W-2'].aliases = ['built-rails-9176']; // The replaced PR.
    const candidates = () => mergeCloses(store.state.work, Object.fromEntries(sourceIndex(store.state)), {
      prState: url => url === PR ? 'MERGED' : null, openQuestions: id => derivedCtx(store.state, id).openQuestions, track: () => 'stream',
    });
    const transition = c => {
      const prs = [{ url: PR, state: 'MERGED', mergedAt: NOW }];
      store.appendAll(mergeCommands(c, prs, store.state.questions, supportOf(store.state, c.id)), { now: NOW, by: 'poller (merged)' });
    };
    assert.deepEqual(candidates().map(c => c.id), ids);
    transition(candidates()[0]);
    // A later poll sees just the stranded case even while its partner is already awaiting confirmation.
    assert.deepEqual(candidates().map(c => c.id), ['W-2']);
    const checkpointIds = [];
    for (const work of ids) {
      assert.equal((await f.act(S1, 'ask', ask('confirmed', { work, title: `Customer confirmation for ${work}` })))[0], 200);
      checkpointIds.push(Object.keys(store.state.questions).at(-1));
    }
    transition(candidates()[0]);
    assert.deepEqual(candidates(), []);
    assert.deepEqual(ids.map(id => store.state.work[id].phase), ['awaiting_confirmation', 'awaiting_confirmation']);
    assert.deepEqual(checkpointIds.map(id => store.state.questions[id].status), ['open', 'open']);
    assert.equal((await f.act('local-head', 'answer', { id: checkpointIds[0], choice: 'a' }))[0], 200);
    assert.deepEqual(ids.map(id => store.state.work[id].phase), ['done', 'awaiting_confirmation']);
    assert.equal(store.state.questions[checkpointIds[1]].status, 'open');
  } finally { f.close(); }
});

test('a merged support record satisfies the records that depend on it (W-677)', async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Follow-up' });
    f.store.append({ kind: 'update', target: 'W-2', payload: { deps: ['W-1'] } }, { now: NOW, by: 'test' });
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'merged', prs: [{ url: PR, state: 'MERGED' }] } }, { now: NOW, by: 'poller (merged)' });
    assert.deepEqual(derivedCtx(f.store.state, 'W-2').openDeps, []);
  } finally { f.close(); }
});

test('checkpoint details sent as lists or objects are kept readable, and an empty one counts as missing (W-681)', async () => {
  const f = await serve();
  try {
    const details = { threadRead: { comments: ['6394739'], attachments: ['grades.csv'] }, facts: ['One position each.', 'Validation tables are correct.'], hypothesis: "Casey: the ADP job title's level." };
    assert.equal((await f.act(S1, 'ask', ask('intake', { details })))[0], 200);
    const q = f.store.state.questions['SO-1'];
    assert.match(q.details.facts, /One position each\.[\s\S]*Validation tables are correct\./);
    assert.match(q.details.threadRead, /"attachments"[\s\S]*grades\.csv/);
    assert.doesNotMatch(JSON.stringify(q.details), /object Object/);
    assert.match((await f.act(S1, 'ask', ask('intake', { details: { ...details, facts: [] } })))[1].error, /facts/);
  } finally { f.close(); }
});

test("support checkpoints reach Alex in their own channel with SO ids, never in his decision questions (W-682)", async () => {
  const { readTool } = await import('../mcp/server.mjs');
  const f = await serve();
  try {
    await f.act(S1, 'ask', { title: 'Which grade wins?', options: [{ key: 'a', text: 'ADP' }], work: 'W-1', wwbd: 'no passage applies' });
    assert.equal((await f.act(S1, 'ask', ask('intake', { details: { ...INTAKE, facts: ['One position each.'] } })))[0], 200);
    const s = f.store.state;
    assert.deepEqual(readTool(s, 'questions').map(q => q.id), ['TB-1']);
    const [cp] = readTool(s, 'checkpoints');
    assert.equal(cp.id, 'SO-1');
    assert.equal(cp.record.id, 'W-1');
    assert.match(cp.details.facts, /One position each\./);
    await f.act(S1, 'progress', { work: 'W-1', waitingOn: 'SO-1' });
    assert.equal(f.store.state.work['W-1'].waitingOn?.who, 'SO-1', 'a record can wait on a checkpoint by its SO id');
  } finally { f.close(); }
});

test("a support record's diagnosis round closing with no change ends the round, not the record; reopen repairs one closed before the fix (W-684)", async () => {
  const diagnose = async f => {
    assert.equal((await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R1', kind: 'discovery', status: 'started', owner: S1, evidence: 'brief' }))[0], 200);
    const [code, body] = await f.act(S1, 'done', { work: 'W-1', assignmentId: 'R1', expectedVersion: 1, noChange: { verifiedOn: 'bc489ef', evidence: 'Discovery only (support intake, W-677)' } });
    assert.equal(code, 200, JSON.stringify(body));
  };
  const plain = await serve({ support: false });
  try {
    plain.store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: null } } }, { now: NOW, by: 'test' });
    await plain.act(S1, 'ask', { title: 'Check it?', options: [{ key: 'a', text: 'yes' }], work: 'W-1', wwbd: 'no passage applies' });
    await plain.act('local-head', 'answer', { id: 'TB-1', choice: 'a', contradicts: [] });
    await diagnose(plain);
    assert.equal(plain.store.state.work['W-1'].phase, 'done', 'other work still closes as no-change');
  } finally { plain.close(); }
  const f = await serve();
  try {
    f.store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: null } } }, { now: NOW, by: 'test' });
    await diagnose(f);
    assert.equal(f.store.state.work['W-1'].phase, 'ready', 'waits on its sign-offs, then its fix round');
    assert.equal(f.store.state.work['W-1'].completion, null);
    // The W-670 shape: closed by a no-change diagnosis before this fix (no support flag on the event).
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'assign', assignmentId: 'R2', kind: 'discovery', status: 'started', owner: S1, evidence: 'brief' } }, { now: NOW, by: S1 });
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'assignment_done', assignmentId: 'R2', expectedVersion: 1, noChange: { verifiedOn: 'bc489ef', evidence: 'Discovery only' } } }, { now: NOW, by: S1 });
    assert.equal(f.store.state.work['W-1'].phase, 'done');
    const re = await f.act('triage board worker', 'reopen', { work: 'W-1', note: 'W-684: closed before its sign-offs' });
    assert.equal(re[0], 200, JSON.stringify(re[1]));
    assert.equal(f.store.state.work['W-1'].phase, 'ready');
  } finally { f.close(); }
});

test("a support intake is refused until it names every comment in the factory's own thread snapshot, whichever seat files it (W-685)", async () => {
  const { threadSnapshot } = await import('../core/support.mjs');
  const snap = threadSnapshot({ id: 'W-1' }, { id: '41625126', name: 'Generous Brands workflow', description: 'Update the workflow.', total: 3, attachments: ['template.pdf'],
    comments: [{ id: '6400001', by: 1, at: '2026-11-29', body: 'Template attached.' }, { id: '6400002', by: 2, at: '2026-11-30', body: 'Finance moves to step 2.' }] });
  assert.deepEqual(snap.commentIds, ['6400001', '6400002']);
  assert.match(snap.text, /template\.pdf[\s\S]*Comment 6400001[\s\S]*Comment 6400002[\s\S]*1 older comment\(s\) were not returned/);
  const f = await serve();
  try {
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'support_thread', path: 'data/support-threads/W-1.md', commentIds: snap.commentIds, total: 3, hash: snap.hash } }, { now: NOW, by: 'teamwork' });
    const [code, body] = await f.act(S1, 'ask', ask('intake', { details: { ...INTAKE, threadRead: 'Task text only; this seat cannot read Teamwork comments.' } }));
    assert.equal(code, 409);
    assert.match(body.error, /6400001, 6400002/);
    assert.equal((await f.act(S1, 'ask', ask('intake', { details: { ...INTAKE, threadRead: 'Description, comments 6400001 and 6400002, template.pdf.' } })))[0], 200);
  } finally { f.close(); }
  const none = await serve();
  try {
    delete none.store.state.work['W-1'].supportThread;
    assert.equal((await none.act(S1, 'ask', ask('intake')))[0], 200, 'no Teamwork task anywhere on its chain: nothing to read');
    none.store.append({ kind: 'update', target: 'W-1', payload: { links: { source: 'https://builtforteams.teamwork.com/app/tasks/41625126' } } }, { now: NOW, by: 'test' });
    await none.act('local-head', 'create', { title: 'Spun off' });
    none.store.append({ kind: 'update', target: 'W-2', payload: { parent: 'W-1', alexAsked: true } }, { now: NOW, by: 'test' });
    assert.match((await none.act(S1, 'ask', { ...ask('intake'), work: 'W-2' }))[1].error, /snapshot isn't fetched yet/, 'its parent has a task, not yet read');
    none.store.append({ kind: 'event', target: 'W-1', payload: { type: 'support_thread', path: 'data/support-threads/W-1.md', commentIds: ['6394739'], total: 1, hash: 'abc123' } }, { now: NOW, by: 'teamwork' });
    assert.equal((await none.act(S1, 'ask', { ...ask('intake'), work: 'W-2' }))[0], 200, "a spun-off record's intake covers its parent's thread");
  } finally { none.close(); }
});

test("a support record carries its Teamwork thread as an artifact a worker reads through the factory, apart from review reports (W-686)", async () => {
  const { readRecord } = await import('../mcp/server.mjs'), { pendingArtifacts } = await import('../core/artifacts.mjs');
  const f = await serve();
  try {
    f.store.append({ kind: 'artifact', payload: { key: 'W-1@thread:abc123', work: 'W-1', head: null, link: 'data/support-threads/W-1.md', from: 'host', status: 'retained', found: 'data/support-threads/W-1.md', sha256: 'f'.repeat(64), bytes: 900 } }, { now: NOW, by: 'teamwork' });
    const arts = readRecord(f.store.state, 'W-1').artifacts;
    assert.equal(arts.find(a => a.key === 'W-1@thread:abc123').url, `/api/artifacts/${'f'.repeat(64)}`);
    assert.deepEqual(pendingArtifacts(f.store.state), [], 'not a review report waiting to be copied');
  } finally { f.close(); }
});

test('a root-cause sign-off says which prod-only values the fix takes as arguments, or "none" (W-689)', async () => {
  const f = await serve();
  try {
    await f.sign('intake');
    const { prodValues, ...without } = ROOT;
    assert.match((await f.act(S1, 'ask', ask('root-cause', { details: without })))[1].error, /prodValues \(values only production knows/);
    assert.equal((await f.act(S1, 'ask', ask('root-cause', { details: { ...ROOT, prodValues: 'share_link_id: the link Trillium names, found in Link Sharing settings; rake support:fix_share_link[share_link_id] (dry run unless CONFIRM=1)' } })))[0], 200);
  } finally { f.close(); }
});

test("a discovery round that brings a plan to Alex ends the round, not the record, while his answer is open (W-709: W-697)", async () => {
  const f = await serve({ support: false });
  try {
    f.store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: null } } }, { now: NOW, by: 'test' });
    await f.act('local-head', 'approve_pr', { work: 'W-1', decision: 'approve', quote: 'design review and plan first' });
    await f.act(S1, 'ask', { title: 'Restructure as D-14 describes?', options: [{ key: 'a', text: 'yes' }, { key: 'b', text: 'no' }], work: 'W-1', wwbd: 'no passage applies' });
    { const r = await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R1', kind: 'discovery', status: 'started', owner: S1, evidence: 'design review, plan before code' }); assert.equal(r[0], 200, JSON.stringify(r[1])); }
    const [code, body] = await f.act(S1, 'done', { work: 'W-1', assignmentId: 'R1', expectedVersion: 1, awaitsGo: false, noChange: { verifiedOn: '915f5e4', evidence: 'Plan delivered as D-14; go asked as TB-1' } });
    assert.equal(code, 200, JSON.stringify(body));
    assert.equal(f.store.state.work['W-1'].phase, 'ready');
    assert.equal(f.store.state.work['W-1'].completion, null);
    await f.act('local-head', 'answer', { id: 'TB-1', choice: 'a', contradicts: [] });
    const [built] = await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R2', kind: 'implementation', status: 'started', owner: S1, evidence: 'Alex approved D-14' });
    assert.equal(built, 200, 'the approved build round is accepted');
  } finally { f.close(); }
});

test('new Teamwork comments on a support record go to a seat that can judge them, asking for one close-or-keep question to Alex only when they settle the case (W-783: W-723 ADP 204)', async () => {
  const { threadNews } = await import('../core/support.mjs');
  const t = { id: '41644930', comments: [{ id: '6463112', by: 610193, body: 'Submitted a support ticket with ADP.' },
    { id: '6463176', by: 610193, body: 'From ADP support: You are getting 204 --> Client has granted NO access to any employees to your integration.' }] };
  const queued = { id: 'W-723', assignments: [] }, cfg = { stream: 'sup: stream-1', lead: 'factory lead' };
  assert.equal(threadNews(queued, t, null, cfg), null, 'the first read is the intake, not news');
  assert.equal(threadNews(queued, t, { commentIds: ['6463112', '6463176'] }, cfg), null, 'nothing new');
  const n = threadNews(queued, t, { commentIds: ['6463112'] }, cfg);
  assert.deepEqual([n.to, n.key], ['factory lead', 'W-723/6463176'], 'no job running: the factory lead judges');
  assert.match(n.text, /6463176 \(user 610193\): "From ADP support.*granted NO access/);
  assert.match(n.text, /Close W-723 as resolved without code\?/);
  assert.doesNotMatch(n.text, /6463112/, 'only the new comments');
  const running = { ...queued, assignments: [{ id: 'R1', status: 'started' }] };
  assert.equal(threadNews(running, t, { commentIds: ['6463112'] }, cfg).to, 'sup: stream-1', 'a running job: its stream judges');
});

test('a support PR that targets anything but production gets no ready checkpoint and is never marked ready (W-797: #9176, #9218 on main)', async () => {
  const { checkpointAsk } = await import('../core/support.mjs');
  const w = { id: 'W-1', head: 'abc1234', links: { pr: PR } };
  assert.throws(() => checkpointAsk(ask('ready'), w, { base: 'main' }), /targets main.*hotfix.*origin\/production/);
  assert.equal(checkpointAsk(ask('ready'), w, { base: 'production' }).checkpoint, 'ready');
  assert.equal(checkpointAsk(ask('intake'), w, { base: 'main' }).checkpoint, 'intake', 'only the ready checkpoint is on the PR');
  const ready = { ...w, phase: 'ready_for_human' }, onMain = { head: 'abc1234', base: 'main' }, why = r => r.some(x => /W-797/.test(x));
  assert.equal(why(prReadyPreflight(ready, onMain, { supportReady: true })), true);
  assert.equal(why(prReadyPreflight(ready, { ...onMain, base: 'production' }, { supportReady: true })), false);
  assert.equal(why(prReadyPreflight(ready, onMain, { supportReady: null })), false, 'non-support work targets main as usual');
});

test("a support record's dispatch notice carries the hotfix rule for the worker's brief (W-797)", async () => {
  const { inboxCommands } = await import('../core/inbox.mjs');
  const f = await serve();
  try {
    const s = f.store.state, w = Object.values(s.work)[0];
    const cmds = inboxCommands({ ...s, work: { ...s.work, [w.id]: { ...w, phase: 'queued', stream: S1, requests: [{ id: 'R1', type: 'dispatch', at: NOW, ack: null }] } } }, { supervisors: [S1], seats: [S1] });
    const text = cmds.cmds.map(c => c.payload.text).find(t => /R1 dispatch/.test(t)) || '';
    assert.match(text, /Support \(W-797\): every support PR is a hotfix: branch off origin\/production, PR base production, title starting "Hotfix:"/);
  } finally { f.close(); }
});

test("a merged support fix that isn't on production says so, can't be confirmed fixed, and is re-read hourly until a release carries it (W-800: #9277 merged to main)", async () => {
  const { productionChecks } = await import('../core/units.mjs');
  const { checkpointAsk } = await import('../core/support.mjs');
  const f = await serve();
  try {
    const PR2 = PR;
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'merged', prs: [{ url: PR2, state: 'MERGED', mergedAt: NOW }], support: true } }, { now: NOW, by: 'poller' });
    const w = () => f.store.state.work['W-1'], support = () => true;
    assert.equal(w().phase, 'awaiting_confirmation');
    assert.deepEqual(productionChecks(f.store.state.work, support, Date.parse(NOW)), [{ id: 'W-1', prs: [PR2], backport: false }], 'unread: check it');
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'production', prs: [{ url: PR2, base: 'main', on: false }] } }, { now: NOW, by: 'poller' });
    assert.equal(w().production.on, false);
    assert.match(w().updates.at(-1).text, /Merged, not on production: .*pull\/1 merged into main/);
    assert.throws(() => checkpointAsk(ask('confirmed'), w()), /isn't on production.*W-800/);
    assert.deepEqual(productionChecks(f.store.state.work, support, Date.parse(NOW) + 60000), [], 'not again within the hour');
    assert.equal(productionChecks(f.store.state.work, support, Date.parse(NOW) + 3600000).length, 1, 're-read an hour on');
    assert.equal(productionChecks(f.store.state.work, () => false, Date.parse(NOW)).length, 0, 'only support work');
    const row = boardView(f.store.state).find(r => r.id === 'W-1');
    assert.equal(row.phaseLabel, 'Merged, not on production', 'the card says it, not just its detail');
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'production', prs: [{ url: PR2, base: 'main', on: true }] } }, { now: NOW, by: 'poller' });
    assert.equal(checkpointAsk(ask('confirmed'), w()).checkpoint, 'confirmed', 'once a release carries it');
    assert.deepEqual(productionChecks(f.store.state.work, support, Date.parse(NOW) + 7200000), [], 'on production: never re-read');
  } finally { f.close(); }
});

test('a fix an open release PR into production already holds gets no backport, and a dropped backport is never cut again (W-808: #9296 carried #9277)', async () => {
  const { productionChecks, needsBackport } = await import('../core/units.mjs');
  const { backportCreate } = await import('../core/support.mjs');
  const f = await serve();
  try {
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'merged', prs: [{ url: PR, state: 'MERGED', mergedAt: NOW }], support: true } }, { now: NOW, by: 'poller' });
    const REL = 'https://github.com/o/r/pull/9296', read = { url: PR, base: 'main', on: false, release: REL };
    assert.equal(needsBackport(read), false);
    assert.equal(needsBackport({ url: PR, base: 'main', on: false }), true);
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'production', prs: [read] } }, { now: NOW, by: 'poller' });
    assert.equal(f.store.state.work['W-1'].production.prs[0].release, REL);
    assert.match(f.store.state.work['W-1'].updates.at(-1).text, /riding open release .*pull\/9296/);
    const { id } = f.store.append({ kind: 'create', payload: backportCreate(f.store.state.work['W-1'], { url: PR }) }, { now: NOW, by: 'factory (production)' });
    f.store.append({ kind: 'event', target: id, payload: { type: 'drop', alexAsked: 'oh, drop the hotfix', note: 'release carries it' } }, { now: NOW, by: 'local-head' });
    assert.equal(f.store.state.work[id].phase, 'cancelled');
    assert.equal(productionChecks(f.store.state.work, () => true, Date.parse(NOW) + 3600000)[0].backport, true, 'the dropped backport still counts');
  } finally { f.close(); }
});

test('a support fix merged off production gets a backport record that reuses its intake and root cause, and its merge into production marks the original live (W-800)', async () => {
  const { productionChecks } = await import('../core/units.mjs');
  const { backportCreate } = await import('../core/support.mjs');
  const f = await serve();
  try {
    await f.sign('intake'); await f.sign('root-cause');
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'merged', prs: [{ url: PR, state: 'MERGED', mergedAt: NOW }], support: true } }, { now: NOW, by: 'poller' });
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'production', prs: [{ url: PR, base: 'main', on: false }] } }, { now: NOW, by: 'poller' });
    const c = backportCreate(f.store.state.work['W-1'], { url: PR, base: 'main', recentCommits: ['aaa1111', 'bbb2222'] });
    assert.match(c.title, /^Hotfix: backport W-1 \(#1\) to production$/);
    assert.equal(c.links.branch, 'hotfix/w-1-backport', 'a hotfix branch from the first round');
    assert.match(c.objective, /cherry-pick .*aaa1111, bbb2222.*base production/);
    const { id } = f.store.append({ kind: 'create', payload: c }, { now: NOW, by: 'factory (production)' });
    const later = Date.parse(NOW) + 7200000;
    assert.equal(productionChecks(f.store.state.work, () => true, later).find(x => x.id === 'W-1').backport, true, 'one backport per PR');
    const partner = { id: 'W-9', phase: 'awaiting_confirmation', completion: { kind: 'merged', prs: [{ url: PR }] }, production: { on: false, at: NOW } };
    assert.equal(productionChecks({ ...f.store.state.work, 'W-9': partner }, () => true, later).find(x => x.id === 'W-9').backport, true, 'a record sharing the PR files no second backport');
    assert.equal(productionChecks({ 'W-3': { ...partner, id: 'W-3', repo: 'built-customer-implementations' } }, () => true, later).length, 0, 'a repo with no production branch is never read');
    assert.equal(signedOff(f.store.state, id, 'intake'), true);
    assert.equal(signedOff(f.store.state, id, 'root-cause'), true);
    assert.equal(signedOff(f.store.state, id, 'ready'), false, 'its own PR still needs its ready sign-off');
    const BP = 'https://github.com/builtforteams/built-rails/pull/2';
    f.store.append({ kind: 'update', target: id, payload: { links: { pr: BP, branch: 'hotfix/w-1-backport' } } }, { now: NOW, by: 'test' });
    f.store.append({ kind: 'event', target: id, payload: { type: 'merged', prs: [{ url: BP, state: 'MERGED', mergedAt: NOW }], support: true } }, { now: NOW, by: 'poller' });
    assert.equal(f.store.state.work[id].phase, 'done', 'the backport closes on merge; confirmation stays on W-1');
    assert.deepEqual(productionChecks(f.store.state.work, () => true, later).find(x => x.id === 'W-1').prs, [BP], 'W-1 is now read through its backport');
  } finally { f.close(); }
});

test("support work builds on a hotfix branch from its first dispatch, and a brief can't move it off one (W-800)", async () => {
  const { hotfixStamp } = await import('../core/support.mjs');
  const { isHotfix } = await import('../core/work.mjs');
  const w = { id: 'W-725', links: {} };
  const [stamp] = hotfixStamp(true, w);
  assert.deepEqual(stamp.payload.links, { branch: 'hotfix/w-725' });
  assert.equal(isHotfix({ ...w, links: stamp.payload.links }), true, 'isHotfix holds before any PR');
  assert.deepEqual(hotfixStamp(false, w), [], 'other work keeps its branch');
  assert.deepEqual(hotfixStamp(true, { ...w, links: { branch: 'hotfix/x' } }), []);
  assert.deepEqual(hotfixStamp(true, { ...w, links: { pr: PR, branch: 'alex/x' } }), [], 'an existing PR is left alone');
  const f = await serve();
  try {
    f.store.append({ kind: 'update', target: 'W-1', payload: { links: { pr: null } } }, { now: NOW, by: 'test' });
    const [code, body] = await f.act(S1, 'assign', { work: 'W-1', assignmentId: 'R1', kind: 'work', status: 'started', branch: 'alex/tw-1-fix' });
    assert.equal(code, 409);
    assert.match(body.error, /support work: every support PR is a hotfix/);
    const plain = await serve({ support: false });
    try { assert.notEqual((await plain.act(S1, 'assign', { work: 'W-1', assignmentId: 'R1', kind: 'work', status: 'started', branch: 'alex/tw-1-fix' }))[0], 409); } finally { plain.close(); }
    const inFlight = await serve();
    try { assert.notEqual((await inFlight.act(S1, 'progress', { work: 'W-1', text: 'note', branch: 'alex/tw-1-fix' }))[0], 409, 'support work already on a PR keeps its branch'); } finally { inFlight.close(); }
  } finally { f.close(); }
});

test('one place decides that a PR base is production: no other module compares a base to the literal (W-800)', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const files = ['core', 'bin', 'effects', 'views'].flatMap(d => readdirSync(new URL(`../${d}/`, import.meta.url)).filter(f => f.endsWith('.mjs')).map(f => `${d}/${f}`));
  const copies = re => files.filter(f => f !== 'core/work.mjs' && re.test(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')));
  assert.deepEqual(copies(/[!=]==\s*'production'|'production'\s*[!=]==/), [], 'use targetsProduction from core/work.mjs');
  assert.deepEqual(copies(/\^hotfix\\\//), [], 'use isHotfixBranch from core/work.mjs');
});

// W-826: W-809, found on support record W-674, kept inheriting support after Alex called it "a normal fix" (SO-29 b), and
// the factory refused its implementation round without checkpoints. The refusal names the override; the override lets it go.
test("a support refusal names the not-support override, and once Alex's word clears the mark the fix round is assigned (W-826)", async () => {
  const f = await serve();
  try {
    await f.act('local-head', 'create', { title: 'Security find from the support case' });
    f.store.append({ kind: 'update', target: 'W-2', payload: { parent: 'W-1', alexAsked: true } }, { now: NOW, by: 'test' });
    const round = { work: 'W-2', assignmentId: 'R1', kind: 'implementation', status: 'queued', owner: S1, evidence: 'x' };
    let [code, body] = await f.act('board lead', 'assign', round);
    assert.equal(code, 409);
    assert.match(body.error, /checkpoint.*triage support: false with his quote \(W-719\)/);
    [code, body] = await f.act('board lead', 'triage', { work: 'W-2', bucket: 'ready', model: 'default', effort: 'default', support: false, quote: '"it should be a normal fix" (Alex, 2026-12-04)', note: 'SO-29 b' });
    assert.equal(code, 200, JSON.stringify(body));
    [code, body] = await f.act('board lead', 'assign', round);
    assert.equal(code, 200, JSON.stringify(body));
  } finally { f.close(); }
});

const twoGatesOn = f => f.store.append({ kind: 'feature_toggle', payload: { name: 'supportTwoGates', enabled: true } }, { now: NOW, by: 'Alex (dashboard)' });
const PROPOSAL = 'Read the level from the position row; a spec on the ADP import pins it.';
const feedback = (f, sha, ids) => f.store.append({ kind: 'observe_health', target: 'W-1', payload: { head: sha, conflict: false, failing: [], changesRequested: ids.map(id => ({ id, by: 'reviewer-sam', url: `https://x/${id}` })), threads: [] } }, { now: NOW, by: 'github' });

test('with two sign-offs on, Alex signs the understanding and the proposed solution, and a support PR needs no ready sign-off (Phase 5, Alex 12-09)', async () => {
  const f = await serve();
  try {
    twoGatesOn(f);
    await f.sign('intake');
    assert.match((await f.act(S1, 'ask', ask('root-cause')))[1].error, /proposal/, 'the proposed solution carries the fix');
    await f.sign('root-cause', 'a', { details: { ...ROOT, proposal: PROPOSAL } });
    f.head('abc1234');
    assert.match((await f.act(S1, 'ask', ask('ready')))[1].error, /no ready checkpoint/);
    assert.equal(prReadyPreflight(f.store.state.work['W-1'], null, derivedCtx(f.store.state, 'W-1')).some(r => /W-677/.test(r)), false);
  } finally { f.close(); }
});

test("with two sign-offs on, people's feedback on a support PR waits for Alex's sign-off on a proposed resolution, and each sign-off covers only the feedback it saw (Phase 5, Alex 12-09)", async () => {
  const f = await serve();
  const fix = id => f.act(S1, 'assign', { work: 'W-1', assignmentId: id, kind: 'fixes', status: 'queued', owner: S1, evidence: 'brief' });
  const RES = { feedback: '"Use the position row" (https://x/PRR_1)', proposal: 'Switch to the position row; reply on the review with the spec.' };
  try {
    await f.sign('intake');
    await f.sign('root-cause');
    feedback(f, 'abc1234', ['PRR_1']);
    assert.match((await f.act(S1, 'ask', ask('resolution', { details: RES })))[1].error, /checkpoint is one of/, 'off: no resolution checkpoint');
    twoGatesOn(f);
    const [code, body] = await fix('R2');
    assert.equal(code, 409);
    assert.match(body.error, /proposed resolution/);
    const so = await f.sign('resolution', 'a', { details: RES, covers: ['F-99'] });
    assert.deepEqual(f.store.state.questions[so].covers, ['F1'], 'the factory, not the asker, names what it covers');
    assert.equal((await fix('R2'))[0], 200);
    feedback(f, 'abc1234', ['PRR_2']);
    assert.match((await fix('R3'))[1].error, /F2/, 'new feedback needs its own sign-off');
  } finally { f.close(); }
});

test('with two sign-offs on, a new Teamwork comment is acted on only after a resolution sign-off, and a backport asks Alex nothing (Phase 5, Alex 12-09)', async () => {
  const { threadNews, backportCreate } = await import('../core/support.mjs');
  const t = { id: '41644930', comments: [{ id: '1', by: 7, body: 'old' }, { id: '2', by: 7, body: 'Still broken for the night shift.' }] };
  const running = { id: 'W-723', assignments: [{ id: 'R1', status: 'started' }] }, cfg = { stream: 'sup: stream-1', lead: 'factory lead' };
  assert.match(threadNews(running, t, { commentIds: ['1'] }, cfg).text, /Fold anything that changes the running job into it/);
  const on = threadNews(running, t, { commentIds: ['1'] }, { ...cfg, two: true }).text;
  assert.match(on, /Act on none of it before Alex signs off a proposed resolution: ask checkpoint resolution on W-723/);
  assert.doesNotMatch(on, /Fold anything/);
  const pr = { url: `${PR}`, base: 'main', recentCommits: [] }, w = { id: 'W-9', repo: 'built-rails' };
  assert.match(backportCreate(w, pr).objective, /only the ready checkpoint is asked/);
  assert.match(backportCreate(w, pr, { two: true }).objective, /asks Alex nothing/);
});

test("with two sign-offs on, a merged support fix is done at once, watched until its Teamwork task is complete, and listed for a human after a week unconfirmed (Phase 5, Alex 12-09)", async () => {
  const { staleWatched, productionChecks } = await import('../core/units.mjs');
  const { threadNews } = await import('../core/support.mjs');
  const f = await serve();
  try {
    twoGatesOn(f);
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'merged', prs: [{ url: PR, state: 'MERGED', mergedAt: NOW }] } }, { now: NOW, by: 'poller (merged)' });
    const w = () => f.store.state.work['W-1'];
    assert.equal(w().phase, 'done');
    assert.equal(productionChecks(f.store.state.work, () => true, Date.parse(NOW)).length, 1, 'its production state is still read, so a backport can follow');
    const t = { id: '41', comments: [{ id: '1', by: 7, body: 'Still broken for the night shift.' }] };
    assert.match(threadNews(w(), t, { commentIds: [] }, { stream: S1, lead: 'factory lead' }).text, /Reopen W-1\?/);
    const day = 86400000, at = d => Date.parse(NOW) + d * day;
    assert.deepEqual(staleWatched(f.store.state.work, at(6)), [], 'under a week: not stale yet');
    assert.deepEqual(staleWatched(f.store.state.work, at(7)).map(x => x.id), ['W-1']);
    f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'support_confirmed', via: 'teamwork', status: 'completed' } }, { now: NOW, by: 'teamwork' });
    assert.equal(w().completion.confirmed.via, 'teamwork');
    assert.deepEqual(staleWatched(f.store.state.work, at(30)), [], 'confirmed: off the list');
    assert.throws(() => f.store.append({ kind: 'event', target: 'W-1', payload: { type: 'support_confirmed', via: 'teamwork', status: 'completed' } }, { now: NOW, by: 'teamwork' }), /W-1 is done/, 'a second confirmation is refused');
  } finally { f.close(); }
});
