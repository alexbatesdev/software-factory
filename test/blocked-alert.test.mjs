import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reconcile, nextAlert, blockedPollMs, afterRestart, alertedPanes, ALERT_PREFIX } from '../core/blocked-alert.mjs';
import { planBlockedWorkers } from '../core/notifier.mjs';
import { listBlocked } from '../fleet/herdr.mjs';

const T = '2026-12-09T23:30:00.000Z', ids = () => { let n = 0; return () => `block-${++n}`; };
const worker = (status, over = {}) => ({ ref: 'p-7', label: 'sbx: stream-1', status, terminal: 't-1', session: 's-1', agent: 'claude', ...over });
const unblocker = (status = 'idle') => ({ ref: 'p-1', label: 'agent-unblocker', status, terminal: 't-u', session: 'u', agent: 'codex' });
const opts = newId => ({ unblocker: 'agent-unblocker', now: T, newId });

test('one dialog episode gives the unblocker one alert, in the old watcher\'s words (W-995)', () => {
  const newId = ids();
  let eps = reconcile({}, [worker('blocked'), unblocker()], opts(newId));
  const alert = nextAlert(eps, unblocker());
  assert.deepEqual(alert.ids, ['block-1']);
  assert.ok(alert.text.startsWith(`${ALERT_PREFIX} BLOCKED episode=block-1 pane=p-7 `));
  assert.match(alert.text, /sbx: stream-1/);
  eps[alert.ids[0]].notification = 'notified';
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
  assert.equal(nextAlert(eps, unblocker()).ids[0], 'block-2');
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
  eps[nextAlert(eps, unblocker()).ids[0]].notification = 'notified';
  eps = reconcile(eps, [worker('blocked', { screen: 'aaa' }), unblocker()], opts(newId));
  assert.equal(nextAlert(eps, unblocker()), null, 'the same dialog');
  eps = reconcile(eps, [worker('blocked', { screen: 'bbb' }), unblocker()], opts(newId));
  assert.deepEqual([eps['block-1'].resolution, nextAlert(eps, unblocker()).ids[0]], ['a different dialog', 'block-2']);
});

test('herdr calling a pane blocked with no dialog on screen alerts nobody; the dialog reader knows Claude and Codex prompts (W-1049)', async () => {
  const { dialogOnScreen } = await import('../fleet/status.mjs');
  const newId = ids();
  let eps = reconcile({}, [worker('blocked', { dialog: false }), unblocker()], opts(newId));
  assert.equal(nextAlert(eps, unblocker()), null);
  eps = reconcile(eps, [worker('blocked', { dialog: true }), unblocker()], opts(newId));
  assert.equal(nextAlert(eps, unblocker()).ids[0], 'block-1');
  eps = reconcile(eps, [worker('blocked', { dialog: false }), unblocker()], opts(newId));
  assert.equal(eps['block-1'].resolution, 'no dialog on screen', 'a dialog gone before the alert sent is no alert');
  assert.equal(nextAlert(eps, unblocker()), null);
  assert.ok(dialogOnScreen(' Bash command\n   gh pr edit 9486 --body-file x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n tab to amend · esc to cancel'));
  assert.ok(dialogOnScreen('  Would you like to run the following command?\n  › 1. Yes, proceed (y)\n    2. No (esc)'));
  assert.ok(!dialogOnScreen('╭─ OpenAI Codex (v0.120.0) ─╮\n│ model: gpt-6.2 │\n╰──────╯\n› Implement {feature}\n  ? for shortcuts'));
  assert.ok(!dialogOnScreen('Claude Code exited with code 1. Use reconnect to start it again or open-shell to inspect the sandbox.\n^ /Users/alex.bates/Code'));
  assert.ok(!dialogOnScreen('────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'));
});

test('panes blocked together give the unblocker one alert naming each, held while it is busy (W-1281)', () => {
  const newId = ids(), other = worker('blocked', { ref: 'p-9', label: 'sbx: stream-2', terminal: 't-9', session: 's-9' });
  let eps = reconcile({}, [worker('blocked'), unblocker('working')], opts(newId));
  assert.equal(nextAlert(eps, unblocker('working')), null);
  eps = reconcile(eps, [worker('blocked'), other, unblocker('working')], { ...opts(newId), now: '2026-12-09T23:30:05.000Z' });
  assert.equal(nextAlert(eps, unblocker('working')), null);
  assert.deepEqual(Object.values(eps).map(e => e.notification), ['pending', 'pending']);
  const alert = nextAlert(eps, unblocker());
  assert.deepEqual(alert.ids, ['block-1', 'block-2']);
  assert.ok(alert.text.startsWith(`${ALERT_PREFIX} BLOCKED 2 panes: episode=block-1 pane=p-7 label="sbx: stream-1" source_session=s-1 source_run=s-1; episode=block-2 pane=p-9 label="sbx: stream-2" source_session=s-9 source_run=s-9. `));
  assert.match(alert.text, /in each pane .*This alert is not approval\.$/);
  assert.ok(!alert.text.includes('\n'), 'typed into a pane as one line');
  for (const id of alert.ids) eps[id].notification = 'notified';
  assert.equal(nextAlert(eps, unblocker()), null);
  assert.deepEqual([...alertedPanes(eps)], ['p-7', 'p-9']);
});

test('the blocked poll has its own interval from config, apart from the fleet read (W-1281)', () => {
  assert.equal(blockedPollMs({}), 5000);
  assert.equal(blockedPollMs({ poll: { blockedMs: 2000 } }), 2000);
  assert.equal(blockedPollMs({ poll: { blockedMs: 0 } }), 1000);
  assert.equal(blockedPollMs({ poll: { blockedMs: 'soon' } }), 5000);
  const live = readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8');
  assert.match(live, /every\(blockedPollMs\(config\), blockedAlertTick\)/);
  assert.doesNotMatch(live.match(/async function fleetTick\(\) \{[\s\S]*?\n\}/)[0], /blockedAlertTick/);
});

test('the blocked poll reads screens only for blocked panes, and stops at the agent list when none is (W-1281)', async () => {
  const agents = status => [{ pane_id: 'p-7', tab_id: 't1', workspace_id: 'w1', terminal_id: 'x7', agent: 'claude', agent_status: status }, { pane_id: 'p-8', tab_id: 't2', workspace_id: 'w1', terminal_id: 'x8', agent: 'codex', agent_status: 'working' }];
  const poll = async (status, read) => {
    const calls = [], lists = { agent: { agents: agents(status) }, pane: { panes: agents(status).map((p, i) => ({ ...p, label: i ? null : 'sbx: stream-1' })) }, tab: { tabs: [{ tab_id: 't2', label: 'job-2' }] }, workspace: { workspaces: [{ workspace_id: 'w1', label: 'Host' }] } };
    const rows = await listBlocked({ herdr: async what => { calls.push(what); return lists[what]; }, read: async ref => { calls.push(ref); return read(); } });
    return { rows, calls };
  };
  const quiet = await poll('working', () => '');
  assert.deepEqual([quiet.calls, quiet.rows.map(r => [r.ref, r.terminal, r.status])], [['agent'], [['p-7', 'x7', 'working'], ['p-8', 'x8', 'working']]]);
  const { rows, calls } = await poll('blocked', () => 'Do you want to proceed?\n ❯ 1. Yes');
  assert.deepEqual(calls, ['agent', 'pane', 'tab', 'workspace', 'p-7']);
  assert.deepEqual(rows.map(r => [r.label, r.dialog]), [['sbx: stream-1', true], ['Host / job-2', undefined]]);
  const unread = await poll('blocked', () => { throw new Error('timeout'); });
  assert.equal(unread.rows[0].dialog, undefined, 'an unread screen stays unknown, so it still alerts');
});

test('a Codex question queued under a working turn is a dialog, and the output scrolling above it is still the same episode (W-1287)', async () => {
  const codex = output => `• Explored\n  └ ${output}\n\n• Working (10m 59s • esc to interrupt) · 2 background terminals running · /ps to view\n\n• Queued follow-up inputs\n  ? 1 question\n    shift+← to answer\n\n› Ask Codex to do anything\n\n  GPT-6.2-Sol medium · /Users/alex.bates/Code/repos/built-rails-a\n  ← for agents · ? for shortcuts`;
  const agents = [{ pane_id: 'p-9', tab_id: 't1', workspace_id: 'w1', terminal_id: 'x9', agent: 'codex', agent_status: 'blocked' }];
  const lists = { agent: { agents }, pane: { panes: agents.map(p => ({ ...p, label: 'sbx: stream-2' })) }, tab: { tabs: [] }, workspace: { workspaces: [] } };
  const read = async text => (await listBlocked({ herdr: async what => lists[what], read: async () => text }))[0];
  const first = await read(codex('Read w1005-r16-f18-explain.sql')), later = await read(codex('List brakeman\n    + Show details'));
  assert.deepEqual([first.dialog, later.dialog], [true, true]);
  assert.equal(later.screen, first.screen, 'new output above the question is not a new dialog');
  const newId = ids(), w = row => worker('blocked', { ref: 'p-9', label: 'sbx: stream-2', agent: 'codex', dialog: row.dialog, screen: row.screen });
  let eps = reconcile({}, [w(first), unblocker()], opts(newId));
  eps[nextAlert(eps, unblocker()).ids[0]].notification = 'notified';
  eps = reconcile(eps, [w(later), unblocker()], opts(newId));
  assert.deepEqual([Object.keys(eps), nextAlert(eps, unblocker())], [['block-1'], null], 'told once');
  assert.ok(!(await read(codex('x').replace(/• Queued[\s\S]*?to answer\n/, ''))).dialog, 'the same screen with no queued question is no dialog');
});
