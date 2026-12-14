import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../core/work.mjs';
import { ciRedText } from '../views/board.mjs';

// W-1059: red CI at a settled head never sits silently, and a stale fixes request can't block a new round.
const H1 = 'a9c8d148b6ca02caff197a9fc68b6be56a8eadc7', H2 = 'e8bdf6830187dbbab9b2e7569778165d2fcd1e3c', url = 'https://github.com/acme-org/app/pull/9479';
const NOW = '2026-12-13T09:00:00.000Z', at = (h, base = NOW) => new Date(Date.parse(base) + h * 3600e3).toISOString();
const ctx = (now = NOW) => ({ now, by: 'github', openQuestions: 0 });
const ci = (id, status, note, extra = {}) => ({ id, text: 'CI red', severity: null, status, reviewHead: null, note, at: at(-13), source: { type: 'ci', head: H2, ...extra } });
const work = (over = {}) => ({ id: 'W-1', title: 't', phase: 'ready_for_human', head: H2, links: { pr: url }, findings: [], requests: [], updates: [], assignments: [], reviews: [], ...over });
const observe = (w, failing, now = NOW, extra = {}) => W.observeHealth(w, { head: H2, conflict: false, failing, ...extra }, ctx(now));

test('a check red at a head whose CI finding was judged a flake raises its own finding; the same checks raise nothing', () => {
  const w = work({ findings: [ci('F5', 'accepted', 'flake: rspec-3', { checks: ['rspec-3'] })] });
  assert.equal(observe(w, ['rspec-3'], at(-12)), w, 'the same check, before the wait, is already assessed');
  const next = observe(w, ['rspec-3', 'rspec-7'], at(-12));
  const f = next.findings.at(-1);
  assert.deepEqual([f.id, f.status, f.source.checks], ['F2', 'open', ['rspec-7']]);
  assert.equal(next.phase, 'fixes');
});

test('a check red while the CI finding at that head is still open joins it instead of opening a second round', () => {
  const w = work({ phase: 'fixes', findings: [ci('F5', 'open', null, { checks: ['rspec-3'] })] });
  const next = observe(w, ['rspec-3', 'rspec-7']);
  assert.equal(next.findings.length, 1);
  assert.deepEqual(next.findings[0].source.checks, ['rspec-3', 'rspec-7']);
  assert.equal(next.requests.length, 0);
});

test('a stacked PR whose base turns green at the same head gets a finding for the check it had inherited', () => {
  const w = work({ findings: [ci('F5', 'accepted', 'flake: lint', { checks: ['lint'] })] });
  assert.equal(observe(w, ['lint'], at(-12), { inherited: ['rspec-1'] }).findings.length, 1, 'still red on the base: not this PR\'s');
  assert.deepEqual(observe(w, ['lint', 'rspec-1'], at(-12)).findings.at(-1).source.checks, ['rspec-1']);
});

test('a flake verdict still red on its checks after the wait reopens for a fix; before the wait, with a rerun named, or parked, it waits', () => {
  const w = work({ findings: [ci('F5', 'accepted', 'flake: rspec-3', { checks: ['rspec-3'] })] });
  const next = observe(w, ['rspec-3']);
  assert.equal(next.findings[0].status, 'open');
  assert.match(next.findings[0].note, /Still red at e8bdf68 on rspec-3 12h after it was judged a flake/);
  assert.equal(next.phase, 'fixes');
  assert.equal(observe(next, ['rspec-3']), next, 'reopened once, not on every poll');
  assert.equal(observe(w, ['rspec-3'], at(-2)), w, 'before the wait');
  assert.equal(observe(w, []), w, 'green now');
  assert.equal(observe(work({ findings: [ci('F5', 'accepted', 'flake: rspec-3', { checks: ['rspec-3'] })], waitingOn: { who: '#9318', what: 'base' } }), ['rspec-3']).findings[0].status, 'accepted', 'a parked record waits');
  const rerun = work({ findings: [{ ...ci('F5', 'accepted', 'flake: rspec-3', { checks: ['rspec-3'] }), rerun: { id: 'p1', head: H2 } }] });
  assert.equal(observe(rerun, ['rspec-3']), rerun, 'the named rerun decides it');
  const redOnMain = work({ findings: [ci('F5', 'accepted', 'red on main: rspec-3', { checks: ['rspec-3'] })] });
  assert.equal(observe(redOnMain, ['rspec-3']).findings[0].status, 'accepted', 'red on main waits for main to go green');
  assert.equal(observe(redOnMain, ['rspec-3'], NOW, { mainGreen: 'f00dfeed' }).findings.at(-1).source.type, 'merge_main', 'and then asks for a merge of main');
});

test('before the gate a CI finding still covers every check at its head', () => {
  const w = work({ findings: [ci('F5', 'accepted', 'flake: rspec-3')] });
  assert.equal(observe(w, ['rspec-3', 'rspec-7'], '2026-12-11T20:00:00.000Z'), w);
});

test('an unacked fixes request whose head is gone and whose findings settled no longer blocks a new round', () => {
  const stale = { id: 'R1', type: 'fixes', at: at(-30), by: 'github', delivery: 'pending', ack: null, head: H1, findings: ['F1'] };
  const F1 = { ...ci('F1', 'resolved', 'Fixed by e8bdf68'), source: { type: 'ci', head: H1 } };
  const w = work({ findings: [F1], requests: [stale] });
  const next = observe(w, ['rspec-7']);
  assert.deepEqual(next.requests.map(r => [r.id, r.ack?.outcome || null]), [['R1', 'done'], ['R2', null]]);
  assert.match(next.requests[0].ack.note, /head moved from a9c8d14 to e8bdf68/);
  const open = work({ findings: [{ ...F1, status: 'open' }], requests: [stale] });
  assert.equal(observe(open, ['rspec-7']).requests[0].ack, null, 'a finding it named still open keeps it pending');
  const queued = W.applyEvent(work({ findings: [F1], requests: [stale], headVerified: { via: 'github' } }), { type: 'assign', assignmentId: 'R9', kind: 'fixes', status: 'queued', evidence: 'refresh round' }, ctx()).work;
  assert.deepEqual([queued.phase, queued.requests.at(-1).type, queued.requests.at(-1).ack], ['fixes', 'fixes', null], 'a queued fixes round opens its request');
});

test('a red card says how its CI was assessed and what comes next', () => {
  const red = { head: H2, failing: ['rspec-3'] };
  assert.equal(ciRedText(work(), red), 'CI is red on #9479 at e8bdf68: rspec-3');
  assert.match(ciRedText(work({ findings: [ci('F5', 'accepted', 'flake: rspec-3')] }), red), /Assessed as a flake \(F5\): reopens for a fix at \d\d-\d\d \d\d:\d\dZ if still red\.$/);
  assert.match(ciRedText(work({ findings: [ci('F5', 'accepted', 'red on main: rspec-3')] }), red), /Assessed as red on main \(F5\): the factory asks for a merge of main once main is green/);
  assert.match(ciRedText(work({ findings: [ci('F5', 'open', null)] }), red), /Assessing it as F5/);
});

test('a GitHub Actions check still red after its flake verdict reopens without asking for a CircleCI rerun; a CircleCI job still asks for one', () => {
  const LATER = '2026-12-15T09:00:00.000Z';
  const gh = observe(work({ findings: [{ ...ci('F5', 'accepted', 'flake: i18n', { checks: ['Check i18n files are formatted'] }), at: at(-13, LATER) }] }), ['Check i18n files are formatted'], LATER);
  assert.equal(gh.findings[0].status, 'open');
  assert.doesNotMatch(gh.findings[0].note, /CircleCI/);
  assert.match(gh.findings[0].note, /red on main/);
  const cc = observe(work({ findings: [{ ...ci('F5', 'accepted', 'flake: rspec', { checks: ['ci/circleci: test'] }), at: at(-13, LATER) }] }), ['ci/circleci: test'], LATER);
  assert.match(cc.findings[0].note, /Rerun CircleCI once at e8bdf68/);
});
