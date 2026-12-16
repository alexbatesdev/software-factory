import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { failedOver, refreshAgents, streamAgent, reviewAgent, quotaDecision } from '../core/agents.mjs';
import { quotaStop, codexQuotaStop, codexUsage, claudeUsage, usageView, readQuotaEvidence } from '../fleet/context.mjs';
import { planSeatRestarts } from '../fleet/factory.mjs';
import { planRecycles } from '../core/recycle.mjs';
import { pluginKind } from '../hosts/sbx.mjs';
import { openRounds } from '../core/notifier.mjs';

// W-1232 (Alex 12-14): when Claude runs out of usage, every Claude seat, stream and review moves to Codex.
const T = '2026-12-14T19:00:00.000Z';
const row = (text, over = {}) => JSON.stringify({ type: 'assistant', timestamp: T, isApiErrorMessage: true, error: 'rate_limit', message: { content: [{ type: 'text', text }] }, ...over });
const ok = JSON.stringify({ type: 'assistant', timestamp: T, message: { content: [{ type: 'text', text: 'done' }] } });
const individualWeekly = "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your weekly limit resets 2pm (America/Denver)";

test('a Claude session whose last turn hit the subscription limit is a quota stop', () => {
  for (const text of ["You've hit your limit · resets 3pm (Europe/London)", "You've hit your session limit · resets 8pm", "API Error: You've hit your usage limit", 'Claude usage limit reached. Your limit will reset at 5pm'])
    assert.deepEqual(quotaStop([ok, row(text)].join('\n')), { at: T, text }, text);
});

test('a Claude individual spend limit with a weekly reset stops subscription usage', () => {
  assert.deepEqual(quotaStop([ok, row(individualWeekly)].join('\n')), { at: T, text: individualWeekly });
  assert.equal(quotaStop(row(individualWeekly, { error: 'server_error' })), null);
  assert.equal(quotaStop(row("You've hit your individual spend limit")), null);
  assert.equal(quotaStop(row('API Error: gateway budget exceeded (weekly limit resets 2pm)')), null);
  assert.equal(quotaStop(row('Weekly usage: 100% · resets 2pm')), null);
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

// Shapes copied from real Codex session logs (12-07 spend-cap stop, 12-14 usage report).
const done = (error, at = T) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: null, ...error && { error } } });
const capped = { message: 'You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.', codex_error_info: 'usage_limit_exceeded' };
const report = (over = {}) => JSON.stringify({ timestamp: T, type: 'event_msg', payload: { type: 'token_count', info: {}, rate_limits: { limit_id: 'codex', primary: { used_percent: 6.0, window_minutes: 10080, resets_at: 1797657484 }, secondary: null, rate_limit_reached_type: null, ...over } } });

test("a Codex session whose last turn failed on Codex's own usage-limit classification is a quota stop", () => {
  assert.deepEqual(codexQuotaStop([done(null), done(capped)].join('\n')), { at: T, text: capped.message });
});

test('Codex policy, transport and other errors, and a turn that worked after the stop, are not a quota stop', () => {
  for (const info of ['cyber_policy', 'other']) assert.equal(codexQuotaStop(done({ message: 'x', codex_error_info: info })), null, info);
  assert.equal(codexQuotaStop([done(capped), done(null)].join('\n')), null, 'Codex is back');
  assert.equal(codexQuotaStop(report()), null);
});

test('failing Codex over moves every Codex stream, seat and review to Claude, and old Claude-only events still mean Claude', () => {
  const on = failedOver(cfg(), { at: T, from: 'codex' });
  assert.deepEqual(on.routing.supervisors['sup: b'], { worker: 'sbx: b', agent: 'claude', agentSince: T, supervisorKind: 'claude' });
  assert.deepEqual(on.routing.supervisors['sup: a'], { worker: 'sbx: a' }, 'a Claude stream stays as it is');
  assert.deepEqual(on.factory.seats.map(s => s.kind), ['claude', 'claude', 'shell']);
  assert.equal(reviewAgent(on), 'claude');
  assert.equal(failedOver(cfg(), { at: T }).routing.supervisors['sup: b'].agent, 'codex');
  const store = openStore(':memory:');
  store.append({ kind: 'failover', payload: { on: true, from: 'codex', why: 'router: cap' } }, { now: T, by: 'factory (quota)' });
  assert.deepEqual(store.state.failover, { at: T, by: 'factory (quota)', why: 'router: cap', from: 'codex' });
  store.append({ kind: 'quota_park', payload: { on: true, why: 'both' } }, { now: T, by: 'factory (quota)' });
  assert.deepEqual(store.state.quotaPark, { at: T, by: 'factory (quota)', why: 'both' });
  store.append({ kind: 'quota_park', payload: { on: false } }, { now: T, by: 'Alex (dashboard)' });
  assert.equal(store.state.quotaPark, null);
});

test('a stop fails its provider over and parks when both providers stop or recovery is unverified', () => {
  const stop = agent => ({ label: agent === 'codex' ? 'router' : 'lead', agent, at: T, text: 'limit' });
  assert.equal(quotaDecision({ stops: [] }), null);
  assert.deepEqual(quotaDecision({ stops: [stop('claude')] }), { from: 'claude', why: 'lead (claude): "limit" at ' + T });
  assert.equal(quotaDecision({ stops: [stop('codex')] }).from, 'codex');
  assert.equal(quotaDecision({ stops: [stop('claude'), stop('codex')] }).park, true);
  assert.equal(quotaDecision({ failover: { at: T }, stops: [stop('claude')] }), null, 'Claude seats not switched yet still show the old stop');
  assert.equal(quotaDecision({ failover: { at: T }, stops: [stop('codex')] }).park, true, 'never back to the provider that is out');
  assert.equal(quotaDecision({ failover: { at: T, from: 'codex' }, stops: [stop('claude')] }).park, true);
  assert.equal(quotaDecision({ quotaPark: { at: T }, stops: [stop('codex')] }), null);
  const full = reached => ({ codex: { limits: [{ limit: 'premium', reached, stale: false, source: 'router session log' }] } });
  assert.equal(quotaDecision({ stops: [stop('claude')], usage: full('workspace_member_usage_limit_reached') }).park, true, "Codex's own report says it is out too");
  assert.equal(quotaDecision({ stops: [stop('claude')], usage: full(null) }).from, 'claude');
});

test('W-1260: a fallback stop reverses only with fresh successful responses from the original provider', t => {
  const home = mkdtempSync(join(tmpdir(), 'factory-quota-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const claudeDir = join(home, '.claude/projects/factory'), codexDir = join(home, '.codex/sessions/2026/12/14');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  const claude = { label: 'Claude seat', agent: 'claude', session: 'w1260-claude' };
  const codex = { label: 'Codex seat', agent: 'codex', session: 'w1260-codex' };
  const claudeFile = join(claudeDir, claude.session + '.jsonl'), codexFile = join(codexDir, codex.session + '.jsonl');
  const failover = { from: 'claude', at: T }, fresh = '2026-12-14T19:10:00.000Z', stopAt = '2026-12-14T19:11:00.000Z';
  const now = Date.parse('2026-12-14T19:12:00.000Z');
  const claudeResponse = (timestamp, model = 'claude-sonnet') => JSON.stringify({ type: 'assistant', timestamp, message: { model, usage: { output_tokens: 4 } } });
  const codexResponse = JSON.stringify({ timestamp: fresh, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'A successful response' } });
  const decide = (claudeTail, { codexTail = done(capped, stopAt), previous = failover, usage } = {}) => {
    writeFileSync(claudeFile, claudeTail);
    writeFileSync(codexFile, codexTail);
    return quotaDecision({ failover: previous, usage, ...readQuotaEvidence([claude, codex], { home, now }) });
  };
  const next = decide(claudeResponse(fresh));
  assert.equal(next.from, 'codex');
  assert.match(next.why, /Claude served a turn/);
  const store = openStore(':memory:');
  store.append({ kind: 'failover', payload: { on: true, from: failover.from } }, { now: T, by: 'local-head' });
  store.append({ kind: 'failover', payload: { on: true, ...next } }, { now: stopAt, by: 'factory (quota)' });
  const routed = failedOver(cfg(), store.replay().failover);
  assert.equal(streamAgent(routed.routing.supervisors, 'sup: b'), 'claude');
  assert.equal(reviewAgent(routed), 'claude');
  store.close();
  assert.equal(decide(claudeResponse(T)).park, true, 'response predates the switch');
  assert.equal(decide(claudeResponse(fresh), { previous: { ...failover, at: '2026-12-14T18:00:00.000Z' } }).from, 'codex');
  assert.equal(decide(claudeResponse('2026-12-14T18:30:00.000Z'), { previous: { ...failover, at: '2026-12-14T18:00:00.000Z' } }).park, true, 'post-switch response is stale');
  assert.equal(decide(claudeResponse(fresh, '<synthetic>')).park, true, 'synthetic response');
  const claudeLimit = row(individualWeekly, { timestamp: stopAt });
  assert.equal(decide([claudeResponse(fresh), claudeLimit].join('\n')).park, true, 'both currently stopped');
  assert.equal(decide('', { usage: { claude: { limits: [{ stale: false, windows: [{ usedPercent: 0 }] }] } } }).park, true, 'meter alone proves no response');
  const previous = { from: 'codex', at: T };
  assert.equal(decide(claudeLimit, { previous, codexTail: codexResponse }).from, 'claude');
  assert.equal(decide(claudeLimit, { previous, codexTail: done(null, fresh) }).park, true, 'empty completion');
  assert.equal(decide(claudeLimit, { previous, codexTail: codexResponse, usage: { codex: { limits: [{ reached: 'usage_limit_reached', stale: false }] } } }).park, true, 'fresh provider report conflicts');
});

test("usage comes from each provider's own report, per pool, freshest per limit, never summed, with age and unknowns", () => {
  assert.deepEqual(codexUsage(['{"bad', report(), done(null)].join('\n')), { at: T, limit: 'codex', reached: null, windows: [{ usedPercent: 6, windowMinutes: 10080, resetsAt: new Date(1797657484000).toISOString() }] });
  assert.equal(codexUsage(done(null)), null);
  assert.deepEqual(claudeUsage({ at: T, rate_limits: { five_hour: { used_percentage: 34, resets_at: 1797657484 } } }).windows, [{ usedPercent: 34, windowMinutes: 300, resetsAt: new Date(1797657484000).toISOString() }]);
  assert.equal(claudeUsage({ at: T }), null, 'a session with no rate limits yet (no response, or not a subscription)');
  const r = (at, used) => ({ pool: 'codex', source: 's', at, limit: 'codex', reached: null, windows: [{ usedPercent: used }] });
  const v = usageView([r('2026-12-14T18:00:00.000Z', 5), r('2026-12-14T18:50:00.000Z', 6)], { now: Date.parse(T) });
  assert.equal(v.codex.limits.length, 1);
  assert.equal(v.codex.limits[0].windows[0].usedPercent, 6);
  assert.equal(v.codex.limits[0].ageMin, 10);
  assert.equal(v.codex.limits[0].stale, false);
  assert.equal(usageView([r('2026-12-14T17:00:00.000Z', 6)], { now: Date.parse(T) }).codex.limits[0].stale, true, 'an idle reading is marked stale, not dropped');
  assert.match(v.claude.unknown, /no status-line reading/);
});

test("the dashboard button's posts: on names a provider, off clears a usage-limit hold first and then switches back", async () => {
  const store = openStore(':memory:'), config = { roles: {}, routing: { supervisors: { 'sup: a': {} } } };
  const server = http.createServer(createApi({ store, config, now: () => T }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const post = async body => (await fetch(`http://127.0.0.1:${server.address().port}/api/failover`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1' }, body: JSON.stringify(body) })).status;
  try {
    assert.equal(await post({ on: true, from: 'gemini' }), 400);
    assert.equal(await post({ on: true, from: 'codex' }), 200);
    assert.equal(store.state.failover.from, 'codex');
    store.append({ kind: 'quota_park', payload: { on: true, why: 'both' } }, { now: T, by: 'factory (quota)' });
    assert.equal(await post({ on: false }), 200);
    assert.deepEqual([store.state.quotaPark, store.state.failover.from], [null, 'codex'], 'the hold clears, the failover stays');
    assert.equal(await post({ on: false }), 200);
    assert.equal(store.state.failover, null);
    assert.equal(await post({ on: true }), 200);
    assert.equal(store.state.failover.from, 'claude', 'a bare on is the original Claude failover');
  } finally { server.close(); }
});

test('while both providers are held, no seat restarts and no sandbox is rebuilt or restarted onto either', () => {
  const seats = [{ label: 'sup: a', kind: 'codex', role: 'stream-supervisor' }], agents = [{ label: 'sup: a', status: 'idle', ref: 'p1', agent: 'claude' }];
  assert.deepEqual(planSeatRestarts(seats, agents, { messages: {}, work: {} }, { now: T, enabled: true, failover: true, quotaHeld: true }), []);
  const unit = { id: 'u', supervisor: { label: 'sup: a', status: 'idle' }, worker: { label: 'sbx: a', status: 'idle', sandbox: 'box', running: 'claude', agent: 'codex' } };
  assert.deepEqual(planRecycles({ units: [unit], works: {}, supervisors: ['sup: a'], failover: true, quotaHeld: true }).due, []);
});
