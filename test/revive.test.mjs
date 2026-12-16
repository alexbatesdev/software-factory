import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RESTART_TRIES, openJobsSince, reviveWorker, reviveNotices } from '../core/revive.mjs';
import { planRecycles } from '../core/recycle.mjs';
import { boxIn } from '../hosts/sbx.mjs';
import { openStore } from '../core/store.mjs';

const S = 'sup: s', worker = { label: 'sbx: s', sandbox: 'box-1' }, stopped = { status: 'stopped', createdAt: '2026-12-16T20:18:46Z' };
const fail = msg => async () => { throw new Error(msg); };
const run = async (over = {}, keep = () => null) => {
  const calls = [], say = (name, fn) => async (...a) => { calls.push(name); return fn(...a); };
  const h = { boxState: async () => stopped, warm: async () => {}, restart: async () => ({ ok: true, detail: 'fresh session' }), recycle: async () => ({ ok: true, detail: 'recreated' }), ...over };
  const host = Object.fromEntries(Object.entries(h).map(([k, f]) => [k, say(k, f)]));
  return { calls, r: await reviveWorker(worker, { host, keep, log() {} }) };
};

test('a stopped sandbox is started and its agent restarted, never replaced (W-1283)', async () => {
  const { calls, r } = await run();
  assert.deepEqual(calls, ['boxState', 'warm', 'restart']);
  assert.deepEqual([r.ok, r.how], [true, 'started']);
});

test('a sandbox that will not start is replaced, and the failure output is kept', async () => {
  let since;
  const { calls, r } = await run({ warm: fail('503 proxy is not initialized') }, at => { since = at; return null; });
  assert.deepEqual(calls, ['boxState', 'warm', 'recycle']);
  assert.deepEqual([r.ok, r.how], [true, 'replaced']);
  assert.match(r.tried[0], /sbx exec box-1.*503 proxy/);
  assert.equal(since, Date.parse(stopped.createdAt), 'open jobs are judged from when the sandbox was made');
});

test('a sandbox is not replaced while it may hold work, runs, is unlisted or cannot be read', async () => {
  const warm = fail('503');
  const cases = [[{ warm }, () => 'it may hold unpushed work from W-1 R1', /may hold unpushed work/], [{ boxState: async () => ({ status: 'running' }) }, undefined, /is running/],
    [{ boxState: async () => null }, undefined, /doesn't list/], [{ boxState: fail('daemon down') }, undefined, /state is unknown/]];
  for (const [over, keep, why] of cases) {
    const { calls, r } = await run(over, keep);
    assert.ok(!calls.includes('recycle'));
    assert.equal(r.ok, false);
    assert.match(r.detail, why);
  }
});

test('open jobs are those started since the sandbox was made; a round parked before any brief is not one', () => {
  const since = Date.parse(stopped.createdAt), at = '2026-12-16T22:00:00Z';
  const job = (id, a) => ({ id, stream: S, assignments: [{ id: 'R1', at, ...a }] });
  const works = { a: job('W-1', { status: 'blocked', history: [{ status: 'queued', at }, { status: 'started', at }] }), b: job('W-2', { status: 'blocked', history: [{ status: 'queued', at }] }),
    c: job('W-3', { status: 'done', history: [{ status: 'queued', at }, { status: 'started', at }] }), d: { ...job('W-4', { status: 'started' }), stream: 'sup: other' },
    e: job('W-5', { status: 'started', at: '2026-12-16T01:00:00Z' }) };
  assert.deepEqual(openJobsSince(works, S, since), ['W-1 R1']);
});

test('giving up is one message to the lead and one valid question to Alex, both naming the sandbox and what ran', async () => {
  const { r } = await run({ warm: fail('503 proxy'), recycle: fail('volume still referenced') });
  const cmds = reviveNotices({ worker, stream: S, lead: 'factory lead', result: r, at: '2026-12-16T23:30:00.000Z' });
  assert.deepEqual(cmds.map(c => c.kind), ['message', 'ask']);
  for (const text of [cmds[0].payload.text, cmds[1].payload.why]) for (const part of ['box-1', '503 proxy', 'volume still referenced']) assert.ok(text.includes(part), part);
  const s = openStore(':memory:', { supervisors: [S] });
  s.appendAll(cmds, { now: '2026-12-16T23:30:00.000Z', by: 'factory' });
  assert.equal(Object.values(s.state.questions).length, 1);
});

test('only a worker with no agent counts toward the cap; a live one is never offered for repair', () => {
  const plan = (agentSince, extra = {}) => planRecycles({ units: [{ id: 'u', supervisor: { label: S }, worker: { ...worker, status: 'idle', running: 'claude', agent: 'claude' } }], health: { u: { diskPct: 0.3, agentSince } },
    works: {}, supervisors: [S], restartStale: true, goneTwice: new Set(agentSince ? [] : ['u']), ...extra }).due;
  assert.deepEqual(plan(null).map(d => d.dead), [true]);
  assert.deepEqual(plan(Date.now()), []);
  assert.deepEqual(plan(Date.now(), { toolless: new Set(['u']) }).map(d => !!d.dead), [false], 'a restart of a live session is not a dead worker');
});

test('the tick switches to the sandbox after three failures, stops once it gave up, and clears on a live agent', () => {
  assert.equal(RESTART_TRIES, 3);
  const live = readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8');
  assert.match(live, /const tries = d\.dead && reviving\[d\.worker\.label\];\n\s+if \(tries\?\.gaveUp\) continue;/);
  assert.match(live, /if \(tries\?\.fails >= RESTART_TRIES\) \{[\s\S]*?await reviveWorker\([\s\S]*?gaveUp: result\.detail \}; saveReviving\(\); apply\(reviveNotices\(/);
  assert.match(live, /if \(health\[u\.id\]\.agentSince && reviving\[u\.worker\.label\]\) \{ delete reviving/);
});

test('sandbox state comes from sbx ls, and replacing one whose pane is at a shell types no quit into it', () => {
  const json = JSON.stringify([{ name: 'box-1', status: 'stopped', created_at: stopped.createdAt }]);
  assert.deepEqual(boxIn(json, 'box-1'), stopped);
  assert.equal(boxIn(json, 'box-2'), null);
  assert.match(readFileSync(new URL('../hosts/sbx.mjs', import.meta.url), 'utf8'), /if \(!\(await atShell\(worker\)\) && !\(await exitAgent\(worker\)\)\) return/);
});
