import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeTools, withToolsLine, toolsDrift, codexOverrides } from '../fleet/stream-tools.mjs';

const ST = { builtin: ['Read', 'Bash'], mcp: { 'teamwork-mini': ['get_task', 'start_task_dev'], circleci: ['list_runs', 'get_job'], sentry: [] }, servers: { circleci: { url: 'https://mcp.circleci.com/v1/mcp' } } };
const ROLE = '---\nname: stream-supervisor\ntools: Read, Bash, mcp__software-factory__inbox, mcp__teamwork-mini__start_task_dev, mcp__circleci__trigger_run\n---\nbody';

test('a Claude supervisor gets the one set: builtins, its factory tools from the role table, then each server\'s named reads (W-686)', () => {
  const t = claudeTools(ST);
  assert.ok(t.includes('mcp__software-factory__inbox') && t.includes('mcp__software-factory__checkpoints'), 'factory tools come from toolsFor, never retyped');
  assert.ok(t.includes('mcp__teamwork-mini__get_task') && t.includes('mcp__circleci__get_job'));
  assert.ok(!t.some(x => x.startsWith('mcp__sentry')), 'a server with no named tools grants nothing');
  const d = toolsDrift(ROLE, ST);
  assert.ok(d.missing.includes('mcp__teamwork-mini__get_task'));
  assert.deepEqual(d.extra, ['mcp__circleci__trigger_run'], 'a write tool beyond the set shows as drift');
  assert.deepEqual(toolsDrift(withToolsLine(ROLE, ST), ST), { missing: [], extra: [] });
  assert.match(withToolsLine(ROLE, ST), /\nbody$/, 'only the tools line changes');
});

test('a Codex supervisor starts limited to the same named tools, with servers Codex lacks defined (W-686)', () => {
  const o = codexOverrides(ST);
  assert.deepEqual(o, ['-c', 'mcp_servers.teamwork-mini.enabled_tools=["get_task","start_task_dev"]',
    '-c', 'mcp_servers.circleci.url="https://mcp.circleci.com/v1/mcp"', '-c', 'mcp_servers.circleci.enabled_tools=["list_runs","get_job"]']);
  const notYet = codexOverrides({ ...ST, servers: { circleci: { ...ST.servers.circleci, loggedIn: false } } });
  assert.ok(!notYet.some(x => x.includes('circleci')), 'a server Codex is not logged in to is left out, so the seat never starts at an auth prompt');
});

test("a Codex stream supervisor's seat starts with the stream tool set; a Claude one is untouched (W-686)", async () => {
  const { seatsOf, startSeat } = await import('../fleet/factory.mjs');
  const config = { streamTools: ST, routing: { supervisors: { 'sup: stream-2': { workspace: 'Stream 2', supervisorKind: 'codex' }, 'sup: stream-1': { workspace: 'Stream 1', supervisorKind: 'claude' } } } };
  const seats = seatsOf(config), calls = [], herdr = async (...a) => { calls.push(a); return {}; };
  assert.equal(seats.find(s => s.label === 'sup: stream-1').codexArgs, undefined);
  await startSeat(seats.find(s => s.label === 'sup: stream-2'), 'w9:p1', herdr);
  const start = calls.find(c => c[1] === 'start');
  assert.ok(start.includes('mcp_servers.circleci.enabled_tools=["list_runs","get_job"]'));
});
