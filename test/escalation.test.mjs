import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weekOf, currentDev, escalationAsk, escalationPlan, openEscalationAsk } from '../core/escalation.mjs';
import { openStore } from '../core/store.mjs';

const MON = '2026-12-07T16:00:00.000Z', SAT = '2026-12-12T16:00:00.000Z', LAST_WEEK = '2026-12-04T16:00:00.000Z';
const PR = 'https://github.com/o/r/pull/1';
const pr = (over = {}) => ({ url: PR, author: 'alex', open: true, isDraft: false, requested: ['jmcdonald-ut'], reviews: [], ...over });
const state = (over = {}) => ({ work: { 'W-1': { id: 'W-1', links: { pr: PR } } }, questions: {}, escalationDev: { login: 'cbprice', at: MON }, ...over });
const plan = (s, p = pr(), support = true) => escalationPlan(s, new Map([['W-1', p]]), { isSupport: () => support, now: MON });

test("weeks run Monday to Sunday in Denver time, and last week's escalation dev is stale", () => {
  assert.deepEqual(weekOf(MON), { monday: '2026-12-07', weekday: true });
  assert.deepEqual(weekOf('2026-12-08T05:00:00.000Z'), { monday: '2026-12-07', weekday: true }, '22:00 Monday in Denver');
  assert.deepEqual(weekOf(SAT), { monday: '2026-12-07', weekday: false });
  assert.equal(currentDev({ login: 'cbprice', at: MON }, SAT), 'cbprice');
  assert.equal(currentDev({ login: 'cbprice', at: LAST_WEEK }, MON), null);
});

test('W-874: a ready support PR gets the escalation dev requested once; never a draft, a non-support PR, their own PR, or one they are already on', () => {
  assert.deepEqual(plan(state()), [{ work: 'W-1', pr: PR, login: 'cbprice' }]);
  assert.deepEqual(plan(state(), pr({ isDraft: true })), [], 'a draft waits for Alex\'s ready checkpoint');
  assert.deepEqual(plan(state(), pr(), false), [], 'support PRs only');
  assert.deepEqual(plan(state(), pr({ author: 'CBPrice' })), [], 'GitHub refuses the author as a reviewer');
  assert.deepEqual(plan(state(), pr({ requested: ['cbprice'] })), [], 'already requested (the round robin may pick them)');
  assert.deepEqual(plan(state(), pr({ reviews: [{ by: 'cbprice', state: 'APPROVED' }] })), [], 'already reviewed');
  assert.deepEqual(plan(state({ work: { 'W-1': { id: 'W-1', links: { pr: PR }, escalationRequests: [{ login: 'cbprice', pr: PR }] } } })), [], 'asked once');
  assert.deepEqual(plan(state({ escalationDev: { login: 'cbprice', at: LAST_WEEK } })), [], "last week's dev isn't requested");
  const twin = state({ work: { 'W-1': { id: 'W-1', links: { pr: PR } }, 'W-2': { id: 'W-2', links: { pr: PR } } } });
  assert.deepEqual(escalationPlan(twin, new Map([['W-1', pr()], ['W-2', pr()]]), { isSupport: () => true, now: MON }).map(r => r.work), ['W-1'], 'two records on one PR ask once');
  const done = state({ work: { 'W-1': { id: 'W-1', links: { pr: PR } }, 'W-2': { id: 'W-2', links: { pr: PR }, escalationRequests: [{ login: 'cbprice', pr: PR }] } } });
  assert.deepEqual(escalationPlan(done, new Map([['W-1', pr()]]), { isSupport: () => true, now: MON }), [], 'already asked through the other record');
});

test('W-874: an unset or stale escalation dev is asked of Alex once a week, on a weekday, and the question closes once it is set', () => {
  const ask = escalationAsk(state({ escalationDev: null }), MON, true);
  assert.equal(escalationAsk(state({ escalationDev: null }), MON, false), null, 'DQ-334 deferred: no roster prompt with reviewer requests off');
  assert.equal(escalationAsk(state({ escalationDev: null }), '2026-12-14T16:00:00Z'), null, 'a new week and an unset switch also stay quiet');
  assert.equal(ask.payload.item, 'escalation-dev:2026-12-07');
  assert.match(ask.payload.title, /week of 2026-12-07/);
  assert.equal(escalationAsk(state({ escalationDev: { login: 'x', at: LAST_WEEK } }), MON, true)?.payload.item, 'escalation-dev:2026-12-07', 'stale counts as unset');
  assert.equal(escalationAsk(state(), MON, true), null, 'set this week');
  assert.equal(escalationAsk(state({ escalationDev: null }), SAT, true), null, 'not on a weekend');
  const asked = state({ escalationDev: null, questions: { 'DQ-9': { item: 'escalation-dev:2026-12-07', status: 'open' } } });
  assert.equal(escalationAsk(asked, MON, true), null, 'one question a week');
  assert.equal(openEscalationAsk(asked, MON), 'DQ-9');
});

test('W-874: the dashboard setting folds into state, and an empty login clears it', () => {
  const s = openStore();
  s.append({ kind: 'escalation_dev', payload: { login: 'cbprice' } }, { now: MON, by: 'Alex (dashboard)' });
  assert.deepEqual(s.state.escalationDev, { login: 'cbprice', at: MON, by: 'Alex (dashboard)' });
  s.append({ kind: 'escalation_dev', payload: { login: null } }, { now: MON, by: 'Alex (dashboard)' });
  assert.equal(s.state.escalationDev, null);
});
