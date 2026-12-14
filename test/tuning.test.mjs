import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../core/store.mjs';
import { commandsFor } from '../core/actions.mjs';
import { autoDispatchPlan } from '../core/dispatch.mjs';
import { claudeTuned, codexTuned } from '../hosts/sbx.mjs';

// Alex, 11-11 ("go deep-model"): a record can ask for a model and an effort, set separately; the worker restarts with them.
const ctx = { now: '2026-11-11T18:00:00.000Z', by: 'board lead' };
const S1 = 'sup: stream-1', S2 = 'sup: stream-2', HOST = 'sup: host';
const cfg = { supervisors: { [S1]: { worker: 'sbx: stream-1' }, [S2]: { worker: 'sbx: stream-2', agent: 'codex' }, [HOST]: { repos: { 'teamwork-mini-mcp': '~' } } } };
const w = (id, over = {}) => ({ id, title: 'x', phase: 'ready', priority: 3, owner: null, stream: null, streamPin: null, openQuestions: 0, openDeps: [], externalDeps: [], requests: [], assignments: [], links: {}, ...over });
const plan = (works, running = {}) => Object.fromEntries(autoDispatchPlan(works, { ...cfg, running }).map(p => [p.id, p]));

test('triage and create set model and effort separately; an unknown value is refused, and "default" clears it', () => {
  const store = openStore(':memory:');
  const run = (action, args) => { for (const c of commandsFor(action, { ...args, by: ctx.by })) store.append(c, ctx); };
  run('create', { title: 'Subtle race', model: 'opus', effort: 'xhigh' });
  assert.deepEqual([store.state.work['W-1'].model, store.state.work['W-1'].effort], ['opus', 'xhigh']);
  run('create', { title: 'Plain' });
  assert.equal('model' in store.state.work['W-2'], false, 'records that ask for nothing carry nothing');
  run('triage', { work: 'W-2', bucket: 'ready', note: 'n', effort: 'high' });
  assert.deepEqual([store.state.work['W-2'].model ?? null, store.state.work['W-2'].effort], [null, 'high']);
  run('triage', { work: 'W-1', bucket: 'ready', note: 'n', model: 'default' });
  assert.deepEqual([store.state.work['W-1'].model, store.state.work['W-1'].effort], [null, 'xhigh']);
  assert.throws(() => run('triage', { work: 'W-1', bucket: 'ready', note: 'n', effort: 'max' }), /effort/);
  assert.throws(() => run('create', { title: 'x', model: 'gpt-9' }), /model/);
});

test("a record whose model or effort differs from its stream worker's restarts that worker first; a match dispatches", () => {
  let p = plan([w('W-1', { model: 'opus', effort: 'high' })]);
  assert.deepEqual([p['W-1'].action, p['W-1'].to, p['W-1'].want], ['retune', S1, { model: 'opus', effort: 'high' }], 'a model goes only to a Claude stream');
  p = plan([w('W-1', { model: 'opus', effort: 'high' })], { [S1]: { model: 'opus', effort: 'high' } });
  assert.equal(p['W-1'].action, 'queue');
  p = plan([w('W-1')], { [S1]: { model: 'opus', effort: 'high' }, [S2]: { model: null, effort: 'high' } });
  assert.equal(p['W-1'].action, 'retune', 'a record asking for nothing puts a tuned worker back to its defaults');
  assert.deepEqual(p['W-1'].want, { model: null, effort: null });
  p = plan([w('W-1', { effort: 'high', owner: S2, stream: S2, streamPin: { by: 'Alex' } })]);
  assert.deepEqual([p['W-1'].action, p['W-1'].to], ['retune', S2], 'effort alone suits Codex too');
  // W-881: a sized record isn't kept off Codex; the Codex worker runs its effort and ignores the Claude model.
  p = plan([w('W-1', { model: 'opus', effort: 'high', owner: S2, stream: S2, streamPin: { by: 'Alex' } })]);
  assert.deepEqual([p['W-1'].action, p['W-1'].to, p['W-1'].want], ['retune', S2, { model: null, effort: 'high' }]);
  p = plan([w('W-1', { model: 'opus', owner: S2, stream: S2, streamPin: { by: 'Alex' } })]);
  assert.equal(p['W-1'].action, 'queue');
});

test('W-881: a free Codex stream takes a record sized for a Claude model', () => {
  const p = plan([w('W-1', { model: 'sonnet', effort: 'medium' })], { [S1]: { model: 'opus', effort: 'high' } });
  const busy = autoDispatchPlan([w('W-0', { phase: 'implementation', owner: S1, stream: S1, assignments: [{ id: 'R1', kind: 'implementation', status: 'started' }] }), w('W-1', { model: 'sonnet', effort: 'medium' })], { ...cfg, running: {}, now: '2026-11-11T18:00:00.000Z', agentFallbackMs: 0 });
  assert.equal(p['W-1'].to, S1);
  assert.deepEqual(busy.filter(x => x.id === 'W-1').map(x => x.to), [S2]);
});

test('a host stream starts a fresh worker per job, so its dispatch carries the flags instead of a restart', () => {
  const p = plan([w('W-1', { repo: 'teamwork-mini-mcp', model: 'opus', effort: 'xhigh' })]);
  assert.equal(p['W-1'].action, 'queue');
  assert.match(p['W-1'].reason, /--model opus --effort xhigh/);
});

test("the sandbox's own config carries the settings: set when asked, removed for the default, other keys kept", () => {
  const base = JSON.stringify({ themeId: 1, hooks: { a: 1 } });
  const tuned = JSON.parse(claudeTuned(base, { model: 'opus', effort: 'xhigh' }));
  assert.deepEqual(tuned, { themeId: 1, hooks: { a: 1 }, model: 'opus', effortLevel: 'xhigh' });
  assert.deepEqual(JSON.parse(claudeTuned(JSON.stringify(tuned), { model: null, effort: null })), { themeId: 1, hooks: { a: 1 } });
  const toml = 'approval = "never"\n\n[tui]\nx = 1\n';
  const t = codexTuned(toml, { effort: 'high' });
  assert.equal(t, 'model_reasoning_effort = "high"\napproval = "never"\n\n[tui]\nx = 1\n', 'a top-level key goes before the first table');
  assert.equal(codexTuned(t, { effort: 'low' }), 'model_reasoning_effort = "low"\napproval = "never"\n\n[tui]\nx = 1\n');
  assert.equal(codexTuned(t, { effort: null }), toml);
});

test('the card names the model and effort a record asked for', async () => {
  const { boardView } = await import('../views/board.mjs');
  const store = openStore(':memory:');
  store.append({ kind: 'create', payload: { title: 'Deep', model: 'opus', effort: 'xhigh' } }, ctx);
  store.append({ kind: 'create', payload: { title: 'Plain' } }, ctx);
  const cards = boardView(store.state, {});
  assert.deepEqual(cards.map(c => c.tuning), ['opus · effort xhigh', null]);
});

// W-913 (W-909 R1, 22:01Z): the live tick recorded a retune as a dispatch with no stream or owner, so it reached nobody.
test('a retune records no dispatch; the record dispatches on the tick after its worker restarts (W-913)', async () => {
  const { dispatches } = await import('../core/dispatch.mjs');
  const works = [w('W-909', { phase: 'queued', effort: 'medium' })];
  const first = autoDispatchPlan(works, cfg);
  assert.deepEqual(first.map(p => p.action), ['retune']);
  assert.deepEqual(dispatches(first), [], 'nothing is dispatched while the worker restarts');
  const next = dispatches(autoDispatchPlan(works, { ...cfg, running: { [S1]: { model: null, effort: 'medium' } } }));
  assert.deepEqual(next.map(p => [p.action, p.to, p.owner]), [['request', S1, S1]], 'then it is requested of its stream, owner set');
});

// W-1023 (Alex 12-10): config.models names the cheaper defaults for every seat, supervisor and worker.
test('with the shipped models, a worker runs sonnet high on Claude and sol medium on Codex (W-1232); xhigh records get the bigger model; a Claude model a record asks for wins only on Claude', async () => {
  const { readFileSync } = await import('node:fs');
  const { models } = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  const p = (works, running = {}) => Object.fromEntries(autoDispatchPlan(works, { ...cfg, models, running }).map(x => [x.id, x]));
  assert.deepEqual(p([w('W-1')])['W-1'].want, { model: 'sonnet', effort: 'high' });
  assert.equal(p([w('W-1')], { [S1]: { model: 'sonnet', effort: 'high' } })['W-1'].action, 'queue', 'a worker already on the defaults is not restarted');
  assert.deepEqual(p([w('W-1', { effort: 'xhigh' })])['W-1'].want, { model: 'opus', effort: 'xhigh' });
  assert.deepEqual(p([w('W-1', { model: 'haiku' })])['W-1'].want, { model: 'haiku', effort: 'high' });
  const pin = { owner: S2, stream: S2, streamPin: { by: 'Alex' } };
  assert.deepEqual(p([w('W-1', pin)])['W-1'].want, { model: 'gpt-6.2-sol', effort: 'medium' });
  assert.deepEqual(p([w('W-1', { ...pin, effort: 'high' })])['W-1'].want, { model: 'gpt-6.2-sol', effort: 'high' }, 'a record that asks for high keeps it');
  assert.deepEqual(p([w('W-1', { ...pin, model: 'opus', effort: 'xhigh' })])['W-1'].want, { model: 'gpt-6.2-astra', effort: 'xhigh' });
});

test('each seat starts on its configured model: haiku for the Claude lead, luna low for the Codex router and unblocker (W-1229), sonnet medium for supervisors, and the Codex models when a seat runs Codex', async () => {
  const { readFileSync } = await import('node:fs');
  const { seatsOf, startSeat } = await import('../fleet/factory.mjs');
  const config = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  const tune = Object.fromEntries(seatsOf(config).map(s => [s.label, s.tune]));
  assert.deepEqual([tune['factory lead'], tune['questions router'], tune['agent-unblocker'], tune['sup: stream-1']],
    [{ model: 'haiku', effort: null }, { model: 'gpt-6-luna', effort: 'low' }, { model: 'gpt-6-luna', effort: 'low' }, { model: 'sonnet', effort: 'medium' }]);
  const calls = [], herdr = async (...a) => { calls.push(a); return {}; };
  const lead = seatsOf(config).find(s => s.label === 'factory lead');
  await startSeat(lead, 'p1', herdr);
  assert.deepEqual(calls.at(-1).slice(calls.at(-1).indexOf('--') + 1), ['--permission-mode', 'auto', '--model', 'haiku', '--agent', 'factory-lead']);
  const codexLead = seatsOf({ ...config, factory: { seats: config.factory.seats.map(s => s.label === 'factory lead' ? { ...s, kind: 'codex' } : s) } }).find(s => s.label === 'factory lead');
  await startSeat(codexLead, 'p1', herdr);
  const args = calls.at(-1);
  assert.ok(args.includes('model="gpt-6-luna"') && args.includes('model_reasoning_effort="low"'));
});

test('a Codex sandbox tune replaces only the top-level model', () => {
  const toml = 'model = "gpt-6.2-astra"\napproval = "never"\n\n[profiles.x]\nmodel = "keep"\n';
  assert.equal(codexTuned(toml, { model: 'gpt-6.2-sol', effort: 'high' }), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\napproval = "never"\n\n[profiles.x]\nmodel = "keep"\n');
  assert.equal(codexTuned(toml, { effort: 'low' }), 'model_reasoning_effort = "low"\n' + toml, 'no model asked: the sandbox keeps its own (W-739)');
});
