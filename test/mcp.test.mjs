import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcp, readTool, toolsFor } from '../mcp/server.mjs';

const config = { roles: { 'local-head': 'local-head', 'questions router': 'questions-router' }, routing: { supervisors: { 'sup: s1': {} } } };
const rpc = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
const fake = () => { const calls = []; return { calls, get: async path => (path === '/api/inbox' ? { messages: [] } : { work: { 'W-1': { id: 'W-1', title: 'T', phase: 'intake' } } }), post: async (action, args, seat) => { calls.push([action, args, seat]); return { ok: true }; } }; };

test("a seat sees only its role's tools, and calls carry its seat, never a claimed name", async () => {
  const api = fake();
  const mcp = createMcp({ config, seatOf: async () => 'questions router', api });
  assert.equal((await mcp(rpc('initialize', { protocolVersion: '2025-06-18' }))).result.serverInfo.name, 'software-factory');
  const names = (await mcp(rpc('tools/list'))).result.tools.map(t => t.name).sort();
  assert.deepEqual(names, ['ack', 'checkpoints', 'create', 'deliverables', 'inbox', 'message', 'questions', 'read', 'route', 'set_owner']);
  const r = await mcp(rpc('tools/call', { name: 'route', arguments: { id: 'TB-1', to: 'sup: s1', by: 'Alex' } }));
  assert.equal(r.result.isError, false);
  assert.deepEqual(api.calls, [['route', { id: 'TB-1', to: 'sup: s1', by: 'Alex' }, 'questions router']]);
  assert.equal((await mcp(rpc('tools/call', { name: 'done', arguments: { work: 'W-1' } }))).result.isError, true);
  assert.equal(await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('an unknown seat gets no tools', async () => {
  const mcp = createMcp({ config, seatOf: async () => 'some pane', api: fake() });
  assert.deepEqual((await mcp(rpc('tools/list'))).result.tools, []);
});

test('read takes a question id, and questions lists what reaches Alex in full, with its record and project', async () => {
  const state = { work: { 'W-1': { id: 'W-1', title: 'Ashby openings', phase: 'clarification', stream: 'sup: s1', project: { name: 'Ashby' } } },
    questions: { 'TB-1': { title: 'Per req?', status: 'open', verification: 'verified', work: 'W-1', options: [{ key: 'a', text: 'per req' }], recommend: 'a', promptedBy: 'reviewer: "count per req"' },
      'TB-2': { title: 'Old', status: 'open', verification: 'unverified', work: 'W-1', options: [] }, 'TB-3': { title: 'Done', status: 'answered', work: 'W-1' } } };
  const mcp = createMcp({ config, seatOf: async () => 'local-head', api: { get: async () => state, post: async (action, args) => readTool(state, action, args) } });
  const text = async (name, args) => JSON.parse((await mcp(rpc('tools/call', { name, arguments: args }))).result.content[0].text);
  assert.equal((await text('read', { question: 'TB-1' })).recommend, 'a');
  assert.equal((await text('read', { work: 'TB-1' })).title, 'Per req?', 'a TB id passed as work still reads the question');
  const qs = await text('questions', {});
  assert.deepEqual(qs.map(q => [q.id, q.record.title, q.record.project]), [['TB-1', 'Ashby openings', 'Ashby']]);
  assert.equal(qs[0].promptedBy, 'reviewer: "count per req"');
});

test('a relabelled pane acts as its new seat on the next call, without restarting the session', async () => {
  const api = fake();
  let label = 'some pane';
  const mcp = createMcp({ config, seatOf: async () => label, api });
  assert.deepEqual((await mcp(rpc('tools/list'))).result.tools, []);
  label = 'questions router';
  assert.equal((await mcp(rpc('tools/call', { name: 'route', arguments: { id: 'TB-1', to: 'sup: s1' } }))).result.isError, false);
  assert.equal(api.calls.at(-1)[2], 'questions router');
});

test("a running session's tools come from the server's current table, and a change is announced with list_changed", async () => {
  let remote = [{ name: 'done', description: 'new', inputSchema: { type: 'object', properties: { report: {} } } }], down = false;
  const api = { ...fake(), tools: async seat => { if (down) throw new Error('ECONNREFUSED'); return seat === 'questions router' ? remote : []; } };
  const mcp = createMcp({ config, seatOf: async () => 'questions router', api });
  assert.deepEqual((await mcp(rpc('initialize', {}))).result.capabilities.tools, { listChanged: true });
  assert.equal(await mcp.changed(), false, 'nothing listed yet, nothing to announce');
  assert.deepEqual((await mcp(rpc('tools/list'))).result.tools, remote);
  assert.equal(await mcp.changed(), false);
  remote = [{ ...remote[0], description: 'newer' }];
  assert.equal(await mcp.changed(), true);
  assert.equal(await mcp.changed(), false, 'announced once');
  down = true;
  assert.equal(await mcp.changed(), false, 'a server blip announces nothing');
  assert.ok((await mcp(rpc('tools/list'))).result.tools.some(t => t.name === 'route'), 'server down: its own table');
});

test('tools/list answers with its own table while the server is still restarting, inside a client timeout', async () => {
  const api = { ...fake(), tools: () => new Promise(() => {}) };
  const mcp = createMcp({ config, seatOf: async () => 'questions router', api, toolsWaitMs: 20 });
  const tools = (await mcp(rpc('tools/list'))).result.tools;
  assert.ok(tools.some(t => t.name === 'route'));
});

// W-1225 (and W-1089): ready records held by the New PRs gate were twice filed as dispatch bugs; the hold never showed on the record.
test("reading a record the dispatch plan holds shows why it waits; one it dispatches or doesn't list shows nothing", () => {
  const state = { work: { 'W-1': { id: 'W-1', phase: 'ready' }, 'W-2': { id: 'W-2', phase: 'ready' }, 'W-3': { id: 'W-3', phase: 'ready' } }, questions: {} };
  const plan = [{ id: 'W-1', action: null, reason: "needs Alex's go to open a new PR (dashboard: New PRs)" }, { id: 'W-2', action: 'dispatch', to: 'sup: s1', reason: 'free stream' }];
  assert.equal(readTool(state, 'read', { work: 'W-1' }, plan).queueWait, "needs Alex's go to open a new PR (dashboard: New PRs)");
  assert.equal(readTool(state, 'read', { work: 'W-2' }, plan).queueWait, undefined);
  assert.equal(readTool(state, 'read', { work: 'W-3' }, plan).queueWait, undefined);
  assert.equal(state.work['W-1'].queueWait, undefined, 'the stored record is untouched');
});

test('a seat reads through the API, which knows the dispatch plan', async () => {
  const calls = [];
  const mcp = createMcp({ config, seatOf: async () => 'local-head', api: { get: async () => { throw new Error('no state read'); }, post: async (action, args) => { calls.push([action, args]); return { id: 'W-1', queueWait: 'held' }; } } });
  const out = JSON.parse((await mcp(rpc('tools/call', { name: 'read', arguments: { work: 'W-1' } }))).result.content[0].text);
  assert.deepEqual(calls, [['read', { work: 'W-1' }]]);
  assert.equal(out.queueWait, 'held');
});

test("the assign tool takes the queueing options the assign event reads, a list as a list (W-1484)", () => {
  const props = toolsFor('local-head').find(t => t.name === 'assign').inputSchema.properties;
  assert.equal(props.afterAssignments.type, 'array');
  assert.equal(props.parallel.type, 'boolean');
  assert.equal(props.expectedVersion.type, 'number');
  assert.ok(props.supersedes);
});

test("a session with no seat gets tools/list's reason as an error, not a result without a tools list (12-30: local-head's pane lost its label)", async () => {
  const mcp = createMcp({ config, seatOf: async () => { throw new Error('Pane w1:p2 has no label.'); }, api: fake() });
  const r = await mcp(rpc('tools/list'));
  assert.equal(r.result, undefined);
  assert.match(r.error.message, /has no label/);
});
