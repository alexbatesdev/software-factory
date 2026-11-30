import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priorDecisions, projectOf } from '../core/decisions.mjs';

const PED = { slug: '2026-10-position-end-date', readme: { teamworkTask: '41384290' }, settled: [
  { id: 'D-043', title: 'Non-admins can edit the end date on the default requisition form', text: '- refs: supersedes D-042, D-023, REQ-046' },
  { id: 'D-044', title: 'REQ-046 change synced to Teamwork before the spec was final', text: '- refs: planning-system-pilot D-024, D-043, REQ-046, https://builtforteams.teamwork.com/app/tasks/41588758' },
  { id: 'D-040', title: 'Flag removal task created before the spec was final', text: 'refs: https://builtforteams.teamwork.com/app/tasks/41500000' },
] };
const state = () => ({
  work: {
    'W-588': { id: 'W-588', project: { id: '41384290', name: 'Position End Date' }, links: { source: 'https://builtforteams.teamwork.com/app/tasks/41588758', pr: 'https://github.com/builtforteams/built-rails/pull/8973' } },
    'W-599': { id: 'W-599', title: 'Position End Date project spec', repo: 'project-planning', links: { branch: 'alex/factory/2026-10-position-end-date-tb267' } },
    'W-9': { id: 'W-9', project: { id: '1', name: 'Other' }, links: {} },
  },
  questions: {
    'TB-267': { title: 'End date in req history', work: 'W-599', status: 'answered', answer: { choice: 'a' } },
    'TB-270': { title: 'Retain the read-only end date for non-admins?', work: 'W-588', status: 'open' },
    'TB-5': { title: 'Unrelated', work: 'W-9', status: 'answered', answer: { choice: 'b' } },
    'TB-6': { title: 'Intake', work: 'W-588', status: 'answered', checkpoint: 'intake', answer: { choice: 'a' } },
  },
});

test("answering TB-270 finds Casey's D-043 and the project's earlier TB answers, not other projects' or checkpoints (W-678)", () => {
  const p = priorDecisions(state(), 'TB-270', [PED]);
  assert.deepEqual(p.decisions.map(d => d.id), ['D-043', 'D-044'], "D-044 names the record's task; D-043 is the decision it refers to");
  assert.deepEqual(p.tbs.map(t => t.id), ['TB-267'], 'same project through the branch slug; not TB-5, not the checkpoint');
  assert.equal(p.unchecked, null);
});

test('an unread or stale planning repo says the product decisions were not checked; a record outside every project has none (W-678)', () => {
  assert.equal(priorDecisions(state(), 'TB-5', [PED]).unchecked, null, 'no planning project: no product decisions to check');
  assert.match(priorDecisions(state(), 'TB-270', null).unchecked, /hasn't been read/);
  assert.match(priorDecisions(state(), 'TB-270', [{ ...PED, settled: undefined }]).unchecked, /predates settled decisions/);
  assert.equal(projectOf(state().work['W-599'], [PED]).slug, PED.slug);
});

test("an answer that may contradict an earlier decision is checked with Alex first; a confirmed one supersedes the older TB and tells its owner (W-678)", async () => {
  const http = await import('node:http'), { openStore } = await import('../core/store.mjs'), { createApi } = await import('../core/api.mjs');
  const S1 = 'sup: stream-1', NOW = '2026-11-30T20:00:00.000Z', store = openStore(':memory:', { supervisors: [S1] });
  const config = { roles: { 'local-head': 'local-head', 'questions router': 'questions-router' }, routing: { supervisors: { [S1]: {} } } };
  const server = http.createServer(createApi({ store, config, now: () => NOW, observed: () => ({ planning: () => ({ planning: [PED], readAt: NOW }) }) }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const act = async (seat, action, args) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': seat, 'x-factory': '1' }, body: JSON.stringify({ action, args }) }); return [r.status, await r.json()]; };
  try {
    await act('local-head', 'create', { title: 'Show Position End Date to all users' });
    store.append({ kind: 'update', target: 'W-1', payload: { stream: S1, links: { source: 'https://builtforteams.teamwork.com/app/tasks/41588758' } } }, { now: NOW, by: 'test' });
    const q = title => act(S1, 'ask', { title, options: [{ key: 'a', text: 'read-only' }, { key: 'b', text: 'editable' }], work: 'W-1', wwbd: 'no passage applies', distinct: true });
    await q('Retain the read-only end date?');
    assert.equal((await act('local-head', 'answer', { id: 'TB-1', choice: 'a', contradicts: [] }))[0], 200, 'nothing earlier on a first answer outside a project is fine either way');
    await q('Editable for non-admins after all?');
    const [code, body] = await act('local-head', 'answer', { id: 'TB-2', choice: 'b' });
    assert.equal(code, 409);
    assert.match(body.error, /TB-1 \(W-1, answered a\)/);
    assert.match(body.error, /This decision contradicts <TB-n \/ D-n: one-line summary>, are you sure\?/);
    assert.equal((await act('local-head', 'answer', { id: 'TB-2', choice: 'b', contradicts: ['TB-1'] }))[0], 400, "a contradiction needs Alex's confirming words");
    assert.equal((await act('local-head', 'answer', { id: 'TB-2', choice: 'b', contradicts: ['TB-1'], quote: 'yes, editable now' }))[0], 200);
    assert.equal(store.state.questions['TB-1'].answer.supersededBy, 'TB-2');
    assert.equal(store.state.questions['TB-2'].answer.quote, 'yes, editable now');
    assert.ok(Object.values(store.state.messages).some(m => m.to === S1 && m.about?.superseded === 'TB-1'), 'the stream acting on TB-1 hears once');
    assert.match((await act('questions router', 'route', { id: 'TB-1', to: S1 }))[1].error, /superseded by TB-2/);
  } finally { server.close(); }
});

test('a product decision is never superseded by a TB answer: recording one against it notes that the decision still governs (W-678)', async () => {
  const http = await import('node:http'), { openStore } = await import('../core/store.mjs'), { createApi } = await import('../core/api.mjs');
  const S1 = 'sup: stream-1', NOW = '2026-11-30T20:00:00.000Z', store = openStore(':memory:', { supervisors: [S1] });
  const server = http.createServer(createApi({ store, config: { roles: { 'local-head': 'local-head' }, routing: { supervisors: { [S1]: {} } } }, now: () => NOW, observed: () => ({ planning: () => ({ planning: [PED], readAt: NOW }) }) }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const act = async (seat, action, args) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/actions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-seat': seat, 'x-factory': '1' }, body: JSON.stringify({ action, args }) }); return [r.status, await r.json()]; };
  try {
    await act('local-head', 'create', { title: 'FIX: Show Position End Date' });
    store.append({ kind: 'update', target: 'W-1', payload: { links: { branch: 'alex/2026-10-position-end-date/req-form', source: 'https://builtforteams.teamwork.com/app/tasks/41588758' } } }, { now: NOW, by: 'test' });
    await act(S1, 'ask', { title: 'Retain the read-only end date?', options: [{ key: 'a', text: 'read-only' }], work: 'W-1', wwbd: 'no passage applies' });
    assert.match((await act('local-head', 'answer', { id: 'TB-1', choice: 'a' }))[1].error, /D-043 \(2026-10-position-end-date, product decision\)/);
    assert.equal((await act('local-head', 'answer', { id: 'TB-1', choice: 'a', contradicts: ['D-043'], quote: 'keep it read-only anyway' }))[0], 200);
    assert.match(store.state.questions['TB-1'].answer.note, /D-043: the product decision governs until decisions.md changes/);
  } finally { server.close(); }
});
