import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../core/store.mjs';
import { failedOver, refreshAgents, streamAgent, reviewAgent } from '../core/agents.mjs';
import { quotaStop } from '../fleet/context.mjs';
import { planSeatRestarts } from '../fleet/factory.mjs';
import { planRecycles } from '../core/recycle.mjs';
import { pluginKind } from '../hosts/sbx.mjs';
import { openRounds } from '../core/notifier.mjs';

// W-1232 (Alex 12-14): when Claude runs out of usage, every Claude seat, stream and review moves to Codex.
const T = '2026-12-14T19:00:00.000Z';
const row = (text, over = {}) => JSON.stringify({ type: 'assistant', timestamp: T, isApiErrorMessage: true, error: 'rate_limit', message: { content: [{ type: 'text', text }] }, ...over });
const ok = JSON.stringify({ type: 'assistant', timestamp: T, message: { content: [{ type: 'text', text: 'done' }] } });

test('a Claude session whose last turn hit the subscription limit is a quota stop', () => {
  for (const text of ["You've hit your limit · resets 3pm (Europe/London)", "You've hit your session limit · resets 8pm", "API Error: You've hit your usage limit", 'Claude usage limit reached. Your limit will reset at 5pm'])
    assert.deepEqual(quotaStop([ok, row(text)].join('\n')), { at: T, text }, text);
});

test('partial limits, other API errors, recovered sessions and subagents are not a quota stop', () => {
  for (const text of ["You've hit your fast limit", 'Sonnet limit reached', 'Fable limit reached', "You've hit your monthly spend limit", 'Context limit reached', 'Login reached its time limit · Please run /login', 'API Error: Your computer went to sleep mid-response.'])
    assert.equal(quotaStop(row(text)), null, text);
  assert.equal(quotaStop([row("You've hit your limit"), ok].join('\n')), null, 'a turn that worked after it means Claude is back');
  assert.equal(quotaStop(row("You've hit your limit", { isApiErrorMessage: false })), null, "the model saying the words isn't the stop");
  assert.equal(quotaStop([ok, row("You've hit your limit", { isSidechain: true })].join('\n')), null);
});

const cfg = () => ({
  routing: { supervisors: { 'sup: a': { worker: 'sbx: a' }, 'sup: b': { worker: 'sbx: b', agent: 'codex', agentSince: '2026-12-01T00:00:00Z', supervisorKind: 'codex' } } },
  factory: { seats: [{ label: 'lead', kind: 'claude' }, { label: 'router', kind: 'codex' }, { label: 'factory software', kind: 'shell' }] },
});

test('failing over moves every Claude stream, seat and review to Codex, leaving config untouched', () => {
  const file = cfg(), on = failedOver(file, { at: T });
  assert.equal(failedOver(file, null), file);
  assert.deepEqual(on.routing.supervisors['sup: a'], { worker: 'sbx: a', agent: 'codex', agentSince: T, supervisorKind: 'codex' });
  assert.equal(on.routing.supervisors['sup: b'].agentSince, '2026-12-01T00:00:00Z', 'a stream already on Codex keeps its date');
  assert.deepEqual(on.factory.seats.map(s => s.kind), ['codex', 'codex', 'shell']);
  assert.equal(reviewAgent(on), 'codex');
  assert.equal(file.routing.supervisors['sup: a'].agent, undefined, 'the file read is not changed');
  const running = cfg();
  refreshAgents(running, on);
  assert.equal(streamAgent(running.routing.supervisors, 'sbx: a'), 'codex', 'the running config takes it on refresh');
  refreshAgents(running, failedOver(cfg(), null));
  assert.equal(streamAgent(running.routing.supervisors, 'sbx: a'), 'claude', 'and drops it when switched back');
});

test('the failover flag is an event, set by the quota stop or a person and cleared by hand', () => {
  const store = openStore(':memory:');
  store.append({ kind: 'failover', payload: { on: true, why: 'lead: limit' } }, { now: T, by: 'factory (quota)' });
  assert.deepEqual(store.state.failover, { at: T, by: 'factory (quota)', why: 'lead: limit' });
  store.append({ kind: 'failover', payload: { on: false } }, { now: T, by: 'Alex (dashboard)' });
  assert.equal(store.state.failover, null);
});

test('in a failover a stream supervisor switches mid-job, since it cannot finish the job out of quota; otherwise it waits', () => {
  const seats = [{ label: 'sup: a', kind: 'codex', role: 'stream-supervisor' }];
  const agents = [{ label: 'sup: a', status: 'done', ref: 'p1', agent: 'claude' }];
  const state = { messages: {}, work: { 'W-1': { id: 'W-1', stream: 'sup: a', assignments: [{ id: 'R1', status: 'started' }] } } };
  const plan = failover => planSeatRestarts(seats, agents, state, { now: T, hourUtc: 23, enabled: true, failover }).map(r => r.seat.label);
  assert.deepEqual(plan(false), []);
  assert.deepEqual(plan(true), ['sup: a']);
  agents[0].status = 'blocked';
  assert.deepEqual(plan(false), []);
  assert.deepEqual(plan(true), ['sup: a'], 'a seat parked at its limit menu still switches in a failover');
});

test('a supervisor restarted mid-job is told its started round as well as the queued ones', () => {
  const works = { 'W-1': { id: 'W-1', stream: 'sup: a', phase: 'implementation', requests: [], assignments: [{ id: 'R1', kind: 'implementation', status: 'started' }, { id: 'R2', status: 'blocked', waitingOn: 'DQ-1' }] } };
  assert.deepEqual(openRounds(works, 'sup: a'), ['W-1 R1 (implementation, started before the restart: resume it from its handoff)'], 'a parked round waits on its blocker, not the fresh session');
});

test('a stream switched to the other agent rebuilds its sandbox between jobs, or at once in a failover', () => {
  const S = 'sup: a', unit = status => ({ id: 'u', supervisor: { label: S, status: 'idle' }, worker: { label: 'sbx: a', status, sandbox: 'box', running: 'claude', agent: 'codex' } });
  const busy = { 'W-1': { id: 'W-1', stream: S, assignments: [{ id: 'R1', status: 'started' }] } };
  const due = (status, works, failover) => planRecycles({ units: [unit(status)], works, supervisors: [S], failover }).due.map(d => d.why);
  assert.deepEqual(due('idle', {}, false), ['its stream now runs codex']);
  assert.deepEqual(due('idle', busy, false), [], 'a running job finishes first');
  assert.deepEqual(due('blocked', busy, true), ['its stream now runs codex']);
  assert.deepEqual(due('working', busy, true), [], 'never a sandbox whose worker is still working');
  const same = { id: 'u', supervisor: { label: S }, worker: { label: 'sbx: a', status: 'idle', running: 'codex', agent: 'codex' } };
  assert.deepEqual(planRecycles({ units: [same], works: {}, supervisors: [S] }).due, []);
  assert.deepEqual([pluginKind('codex'), pluginKind('claude')], ['codex-built', 'claude-code']);
});
