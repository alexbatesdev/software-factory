import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, nextAlert, afterRestart, alertedPanes, ALERT_PREFIX } from '../core/blocked-alert.mjs';
import { planBlockedWorkers } from '../core/notifier.mjs';

const T = '2026-12-09T23:30:00.000Z', ids = () => { let n = 0; return () => `block-${++n}`; };
const worker = (status, over = {}) => ({ ref: 'p-7', label: 'sbx: stream-1', status, terminal: 't-1', session: 's-1', agent: 'claude', ...over });
const unblocker = (status = 'idle') => ({ ref: 'p-1', label: 'agent-unblocker', status, terminal: 't-u', session: 'u', agent: 'codex' });
const opts = newId => ({ unblocker: 'agent-unblocker', now: T, newId });

test('one dialog episode gives the unblocker one alert, in the old watcher\'s words (W-995)', () => {
  const newId = ids();
  let eps = reconcile({}, [worker('blocked'), unblocker()], opts(newId));
  const alert = nextAlert(eps, unblocker());
  assert.equal(alert.id, 'block-1');
  assert.ok(alert.text.startsWith(`${ALERT_PREFIX} BLOCKED episode=block-1 pane=p-7 `));
  assert.match(alert.text, /sbx: stream-1/);
  eps[alert.id].notification = 'notified';
  eps = reconcile(eps, [worker('blocked'), unblocker()], opts(newId));
  assert.equal(Object.keys(eps).length, 1, 'still the same dialog');
  assert.equal(nextAlert(eps, unblocker()), null);
  eps = reconcile(eps, [worker('blocked', { session: null }), unblocker()], opts(newId));
  assert.equal(Object.keys(eps).length, 1, 'a session id herdr drops or learns later is the same episode');
});

test('a dialog cleared before the unblocker could take it sends nothing; a new dialog later is a new episode', () => {
  const newId = ids();
  let eps = reconcile({}, [worker('blocked'), unblocker('working')], opts(newId));
  assert.equal(nextAlert(eps, unblocker('working')), null, 'never typed into a busy unblocker');
  eps = reconcile(eps, [worker('working'), unblocker()], opts(newId));
  assert.equal(eps['block-1'].status, 'superseded');
  assert.equal(nextAlert(eps, unblocker()), null);
  eps = reconcile(eps, [worker('blocked'), unblocker()], opts(newId));
  assert.equal(nextAlert(eps, unblocker()).id, 'block-2');
  assert.equal(reconcile(eps, [worker('blocked', { terminal: 't-2' }), unblocker()], opts(newId))['block-2'].resolution, 'source terminal replaced');
});

test('the unblocker\'s own dialog and plain shells open no episode; an alert caught mid-send is never resent blind', () => {
  assert.deepEqual(reconcile({}, [unblocker('blocked'), worker('blocked', { agent: null })], opts(ids())), {});
  const eps = afterRestart({ 'block-1': { pane: 'p-7', label: 'x', status: 'active', notification: 'submitting', at: T } });
  assert.equal(eps['block-1'].notification, 'uncertain');
  assert.equal(nextAlert(eps, unblocker()), null);
});

test('the factory\'s 5-minute blocked notice skips a dialog the unblocker was already alerted to', () => {
  const units = [{ id: 's1', supervisor: { label: 'sup: stream-1' }, worker: worker('blocked') }];
  const works = { 'W-1': { id: 'W-1', stream: 'sup: stream-1', assignments: [{ id: 'R1', kind: 'fixes', status: 'started' }] } };
  const base = { units, works, supervisors: ['sup: stream-1'], now: 400000, watch: { s1: { since: 0, told: false } } };
  assert.equal(planBlockedWorkers(base).due.length, 1, 'without an alert the supervisor still hears');
  const eps = { 'block-1': { pane: 'p-7', status: 'active', notification: 'notified', at: T } };
  assert.equal(planBlockedWorkers({ ...base, alerted: alertedPanes(eps) }).due.length, 0);
});

test('approved, then blocked at the next prompt between two polls, is a second episode and a second alert', () => {
  const newId = ids();
  let eps = reconcile({}, [worker('blocked', { screen: 'aaa' }), unblocker()], opts(newId));
  eps[nextAlert(eps, unblocker()).id].notification = 'notified';
  eps = reconcile(eps, [worker('blocked', { screen: 'aaa' }), unblocker()], opts(newId));
  assert.equal(nextAlert(eps, unblocker()), null, 'the same dialog');
  eps = reconcile(eps, [worker('blocked', { screen: 'bbb' }), unblocker()], opts(newId));
  assert.deepEqual([eps['block-1'].resolution, nextAlert(eps, unblocker()).id], ['a different dialog', 'block-2']);
});

test('herdr calling a pane blocked with no dialog on screen alerts nobody; the dialog reader knows Claude and Codex prompts (W-1049)', async () => {
  const { dialogOnScreen } = await import('../fleet/status.mjs');
  const newId = ids();
  let eps = reconcile({}, [worker('blocked', { dialog: false }), unblocker()], opts(newId));
  assert.equal(nextAlert(eps, unblocker()), null);
  eps = reconcile(eps, [worker('blocked', { dialog: true }), unblocker()], opts(newId));
  assert.equal(nextAlert(eps, unblocker()).id, 'block-1');
  eps = reconcile(eps, [worker('blocked', { dialog: false }), unblocker()], opts(newId));
  assert.equal(eps['block-1'].resolution, 'no dialog on screen', 'a dialog gone before the alert sent is no alert');
  assert.equal(nextAlert(eps, unblocker()), null);
  assert.ok(dialogOnScreen(' Bash command\n   gh pr edit 9486 --body-file x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n tab to amend · esc to cancel'));
  assert.ok(dialogOnScreen('  Would you like to run the following command?\n  › 1. Yes, proceed (y)\n    2. No (esc)'));
  assert.ok(!dialogOnScreen('╭─ OpenAI Codex (v0.120.0) ─╮\n│ model: gpt-6.2 │\n╰──────╯\n› Implement {feature}\n  ? for shortcuts'));
  assert.ok(!dialogOnScreen('Claude Code exited with code 1. Use reconnect to start it again or open-shell to inspect the sandbox.\n^ /Users/alex.bates/Code'));
  assert.ok(!dialogOnScreen('────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'));
});
