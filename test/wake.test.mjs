import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakePlan } from '../core/wake.mjs';

const state = msgs => ({ messages: Object.fromEntries(msgs.map(m => [m.id, { ackedAt: null, ...m }])) });

test('a seat is woken for new messages, reminded once, and not for acked ones', () => {
  const s = state([{ id: 'M-1', to: 'sup' }, { id: 'M-2', to: 'router', ackedAt: 'x' }]);
  assert.deepEqual(wakePlan(s, {}, 0), [{ seat: 'sup', ids: ['M-1'], reminder: false }]);
  const woken = { sup: { at: 0, ids: ['M-1'] } };
  assert.deepEqual(wakePlan(s, woken, 60000), []);
  assert.deepEqual(wakePlan(s, woken, 21 * 60000).map(w => w.reminder), [true]);
  assert.deepEqual(wakePlan(s, { sup: { ...woken.sup, reminded: true } }, 99 * 60000), []);
  assert.deepEqual(wakePlan(state([{ id: 'M-1', to: 'sup' }, { id: 'M-3', to: 'sup' }]), woken, 1000).map(w => w.ids), [['M-1', 'M-3']]);
});

test('the herdr wake adapter refuses to load in shadow mode', async () => {
  process.env.FACTORY_MODE = 'shadow';
  try { await assert.rejects(import(`../wake/herdr.mjs?shadow=${Date.now()}`), /disabled in shadow mode/); }
  finally { delete process.env.FACTORY_MODE; }
});

test('a seat restarted into a new session is woken again for messages its old session never read', () => {
  const s = state([{ id: 'M-1', to: 'sup' }]);
  const woken = { sup: { at: 0, ids: ['M-1'], reminded: true, session: 'old' } };
  assert.deepEqual(wakePlan(s, woken, 60000, undefined, { sup: 'old' }), []);
  assert.deepEqual(wakePlan(s, woken, 60000, undefined, { sup: 'new' }), [{ seat: 'sup', ids: ['M-1'], reminder: false }]);
});

test("unsent text in a Claude pane's input box is read between its two rules, so a notice waits for Alex (W-798)", async () => {
  const { unsentInput } = await import('../core/wake.mjs');
  const top = `${'─'.repeat(60)} stream-supervisor ─`, rule = '─'.repeat(70);
  const pane = box => `● Done.\n\n✻ Baked for 8s\n\n${top}\n${box}\n${rule}\n  Opus 5.5 · ctx 31%\n  ⏵⏵ auto mode on`;
  assert.equal(unsentInput(pane('❯ ')), '', 'an empty box delivers at once');
  assert.equal(unsentInput(pane('❯ also could we make the factory wait\n  to post')), 'also could we make the factory wait\n  to post');
  assert.equal(unsentInput('a pane with no input box'), '');
});

test('a wake into a pane holding unsent text waits, and goes through once the box is empty or after 15 minutes (W-798)', async () => {
  const { holdForInput } = await import('../core/wake.mjs');
  const rule = '─'.repeat(70), pane = box => `${rule}\n${box}\n${rule}\n  status`;
  assert.equal(holdForInput(pane('❯ half a sentence'), 30000), true);
  assert.equal(holdForInput(pane('❯ '), 30000), false);
  assert.equal(holdForInput(pane('❯ half a sentence'), 15 * 60000), false, 'a box stuck with text cannot hold notices forever');
});

test("an idle nudge to the factory developer waits while Alex types in its pane, like local-head (W-798, 12-08 21:52Z)", async () => {
  const { waitsForInput } = await import('../core/wake.mjs');
  const config = { factory: { seats: [{ label: 'local-head', stays: true }, { label: 'factory-developer', stays: true }, { label: 'factory lead' }] } };
  assert.equal(waitsForInput(config, 'factory-developer'), true);
  assert.equal(waitsForInput(config, 'local-head'), true);
  assert.equal(waitsForInput(config, 'factory lead'), false, 'a seat Alex does not talk to is not held');
});

test("a peer's message to local-head goes through the factory's wake, which waits while Alex is typing there (W-806)", async () => {
  const { refusal } = await import('../core/capabilities.mjs');
  const { wakePlan, waitsForInput, holdForInput } = await import('../core/wake.mjs');
  for (const role of ['stream-supervisor', 'questions-router', 'agent-unblocker', 'factory-lead', 'factory-developer'])
    assert.equal(refusal(role, 'message', { to: 'local-head', text: 'x' }), null, `${role} reaches local-head through the factory`);
  assert.match(refusal('stream-supervisor', 'message', { to: 'sup: stream-2', text: 'x' }), /only local-head/);
  const state = { messages: { 'M-1': { id: 'M-1', to: 'local-head', from: 'sup: host', text: 'W-725 ETA' } } };
  assert.deepEqual(wakePlan(state, {}, 0).map(w => w.seat), ['local-head']);
  assert.equal(waitsForInput({}, 'local-head'), true);
  const rule = '─'.repeat(70), pane = box => `${rule}\n${box}\n${rule}\n  status`;
  assert.equal(holdForInput(pane('❯ Alex mid-sentence'), 1000), true, 'waits while Alex types');
  assert.equal(holdForInput(pane('❯ '), 1000), false, 'then arrives');
});
