import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rerequestPlan } from '../core/rerequest.mjs';

// Alex, 11-11 (W-426): once a non-approving reviewer's feedback is all addressed, the factory re-requests them, once per
// round; approvers and bots are left alone.
const PR = 'https://github.com/acme-org/app/pull/8700';
const rec = (extra = {}) => ({ 'W-1': { id: 'W-1', phase: 'awaiting_human_approval', links: { pr: PR }, rerequests: [], ...extra } });
const review = (by, state, at, commit = 'aaa') => ({ by, state, at, commit, bot: /\[bot\]$|-bot$|^chatgpt-codex-connector$/.test(by) });
const FIX = 'bbbbbbb0c0ffee', FIXED = 'Fixed in bbbbbbb.';
const pr = (over = {}) => ({ url: PR, head: 'bbb', isDraft: false, reviews: [], threads: [], requested: [], commits: [{ sha: FIX, at: '2026-12-31T00:00:00Z' }], ...over });

test('a reviewer who asked for changes is re-requested once the author answered their threads and the head moved', () => {
  const p = pr({ author: 'alex', reviews: [review('reviewer-sam', 'CHANGES_REQUESTED', '2026-11-11T10:00:00Z')], threads: [{ by: 'reviewer-sam', resolved: false, lastBy: 'alex', lastBody: FIXED }, { by: 'reviewer-cb', resolved: false, lastBy: 'reviewer-cb' }] });
  assert.deepEqual(rerequestPlan(rec(), [p]), [{ work: 'W-1', pr: PR, reviewer: 'reviewer-sam', head: 'bbb', reviewAt: '2026-11-11T10:00:00Z', state: 'CHANGES_REQUESTED' }]);
});

test('not while one of their threads has no answer from the author, nor on the head they reviewed, nor on a draft', () => {
  const r = [review('reviewer-sam', 'COMMENTED', '2026-11-11T10:00:00Z')];
  assert.deepEqual(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, threads: [{ by: 'reviewer-sam', resolved: false, lastBy: 'reviewer-sam' }] })]), []);
  assert.deepEqual(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, threads: [{ by: 'reviewer-sam', resolved: false, lastBy: null }] })]), [], 'an unread last reply counts as theirs');
  assert.deepEqual(rerequestPlan(rec(), [pr({ reviews: r, head: 'aaa' })]), [], 'nothing changed since their review');
  assert.deepEqual(rerequestPlan(rec(), [pr({ reviews: r, isDraft: true })]), []);
});

test('an approver is never re-requested, judged by their latest review; bots never are', () => {
  const p = pr({ reviews: [review('reviewer-bc', 'CHANGES_REQUESTED', '2026-11-11T09:00:00Z'), review('reviewer-bc', 'APPROVED', '2026-11-11T11:00:00Z'), review('chatgpt-codex-connector', 'COMMENTED', '2026-11-11T09:00:00Z'), review('built-engineering-bot', 'COMMENTED', '2026-11-11T09:00:00Z')] });
  assert.deepEqual(rerequestPlan(rec(), [p]), []);
});

test('once per round: not again until they review again, and not while GitHub already shows the request', () => {
  const p = pr({ reviews: [review('reviewer-sam', 'CHANGES_REQUESTED', '2026-11-11T10:00:00Z')] });
  assert.deepEqual(rerequestPlan(rec({ rerequests: [{ reviewer: 'reviewer-sam', reviewAt: '2026-11-11T10:00:00Z' }] }), [p]), []);
  assert.deepEqual(rerequestPlan(rec(), [{ ...p, requested: ['reviewer-sam'] }]), []);
  const again = { ...p, reviews: [...p.reviews, review('reviewer-sam', 'COMMENTED', '2026-11-11T12:00:00Z')] };
  assert.equal(rerequestPlan(rec({ rerequests: [{ reviewer: 'reviewer-sam', reviewAt: '2026-11-11T10:00:00Z' }] }), [again]).length, 1, 'a new review starts a new round');
});

test('only for a PR a live record carries', () => {
  const p = pr({ reviews: [review('reviewer-sam', 'CHANGES_REQUESTED', '2026-11-11T10:00:00Z')] });
  assert.deepEqual(rerequestPlan(rec({ phase: 'done' }), [p]), []);
});

test("the board records each re-request on the record, and the reviewer's round is remembered across replays", async () => {
  const { openStore } = await import('../core/store.mjs');
  const s = openStore(':memory:'), c = { now: '2026-11-11T13:00:00.000Z', by: 'board (re-request)' };
  const id = s.append({ kind: 'create', payload: { title: 'x', links: { pr: PR } } }, c).id;
  s.append({ kind: 'event', target: id, payload: { type: 'reviewer_rerequested', reviewer: 'reviewer-sam', reviewAt: '2026-11-11T10:00:00Z', head: 'bbb', state: 'CHANGES_REQUESTED' } }, c);
  assert.deepEqual(s.state.work[id].rerequests.map(r => r.reviewer), ['reviewer-sam']);
  assert.match(s.state.work[id].updates.at(-1).text, /Re-requested reviewer-sam's review.*bbb/);
});

test("the PR author's own replies count as reviews on GitHub; the author is never re-requested", () => {
  const p = pr({ author: 'alexbatesdev', reviews: [review('alexbatesdev', 'COMMENTED', '2026-11-11T10:00:00Z')] });
  assert.deepEqual(rerequestPlan(rec(), [p]), []);
});

test('only a recent round is re-requested: a review older than the window is left alone (Alex, 11-11: recent reviews only)', () => {
  const p = pr({ reviews: [review('reviewer-sam', 'COMMENTED', '2026-10-22T19:11:37Z'), review('reviewer-cb', 'CHANGES_REQUESTED', '2026-11-09T10:00:00Z')] });
  const got = rerequestPlan(rec(), [p], { now: Date.parse('2026-11-11T23:00:00Z'), maxAgeMs: 7 * 86400000 });
  assert.deepEqual(got.map(r => r.reviewer), ['reviewer-cb']);
});

// W-521 (11-16): reviewer-bc's #8876 review was a body with no threads and nobody answered it; he was re-requested anyway
// and said so publicly. A reviewer is re-requested only once everything they said has an answer from the author.
test('never over an unanswered review body: the author must have commented on the PR after it', () => {
  const r = [{ ...review('reviewer-bc', 'COMMENTED', '2026-11-16T20:00:00Z'), body: 'A couple of concerns about the sync order.' }];
  assert.deepEqual(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, comments: [] })]), []);
  assert.deepEqual(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, comments: [{ by: 'alex', at: '2026-11-16T19:00:00Z' }] })]), [], 'a comment from before the review is no answer');
  assert.equal(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, comments: [{ by: 'alex', at: '2026-11-16T21:00:00Z', body: FIXED }] })]).length, 1);
});

test("never while the reviewer has a PR comment newer than the author's last one, or a thread whose last word is theirs, resolved or not", () => {
  const r = [review('reviewer-bc', 'COMMENTED', '2026-11-16T20:00:00Z')];
  assert.deepEqual(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, comments: [{ by: 'alex', at: '2026-11-16T21:00:00Z' }, { by: 'reviewer-bc', at: '2026-11-16T22:00:00Z' }] })]), []);
  assert.deepEqual(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, threads: [{ by: 'reviewer-bc', resolved: true, lastBy: 'reviewer-bc' }] })]), [], 'resolved without a reply is not answered');
  assert.equal(rerequestPlan(rec(), [pr({ author: 'alex', reviews: r, threads: [{ by: 'reviewer-bc', resolved: true, lastBy: 'alex', lastBody: FIXED }] })]).length, 1);
});

// W-816 (Alex, 12-04): Benny's complaints on #8283 and #8876 followed re-requests 9 and 31 minutes after his review.
test('not until 2 hours after their latest review', () => {
  const p = pr({ reviews: [review('reviewer-bc', 'CHANGES_REQUESTED', '2026-12-04T10:00:00Z')] });
  const at = t => rerequestPlan(rec(), [p], { now: Date.parse(t), coolMs: 2 * 3600000 }).length;
  assert.equal(at('2026-12-04T10:31:00Z'), 0);
  assert.equal(at('2026-12-04T11:59:00Z'), 0);
  assert.equal(at('2026-12-04T12:00:00Z'), 1);
});

test('an open thread the author answered no longer blocks: open threads never block merges (Alex, 12-04)', () => {
  const p = pr({ author: 'alex', reviews: [review('reviewer-bc', 'CHANGES_REQUESTED', '2026-12-04T10:00:00Z')], threads: [{ by: 'reviewer-bc', resolved: false, lastBy: 'alex', lastBody: FIXED }] });
  assert.equal(rerequestPlan(rec(), [p]).length, 1);
});

test('at most the limit per tick, oldest review first; the rest wait', () => {
  const ppl = ['a', 'b', 'c', 'd', 'e'], hours = [14, 10, 12, 11, 13];
  const p = pr({ reviews: ppl.map((by, i) => review(`reviewer-${by}`, 'COMMENTED', `2026-12-04T${hours[i]}:00:00Z`)) });
  assert.deepEqual(rerequestPlan(rec(), [p], { limit: 3 }).map(r => r.reviewer), ['reviewer-b', 'reviewer-d', 'reviewer-c']);
});

// W-816 (Alex, 12-04): re-request only when their concerns were fixed, never over a "no change" answer.
const bc = (threads, extra = {}) => pr({ author: 'alex', reviews: [review('reviewer-bc', 'CHANGES_REQUESTED', '2026-12-04T10:00:00Z')], threads, ...extra });
test('a thread answered without a fixing commit (declined, explained, a question back) keeps them off the list', () => {
  assert.deepEqual(rerequestPlan(rec(), [bc([{ by: 'reviewer-bc', resolved: false, lastBy: 'alex', lastBody: 'Out of scope here; leaving as is.' }])]), []);
  assert.deepEqual(rerequestPlan(rec(), [bc([{ by: 'reviewer-bc', resolved: true, lastBy: 'alex', lastBody: 'Did you mean the export path?' }])]), []);
});

test('a cited commit only counts when it is on the PR and newer than their review', () => {
  const t = [{ by: 'reviewer-bc', resolved: false, lastBy: 'alex', lastBody: 'Fixed in aaaaaaa.' }];
  assert.deepEqual(rerequestPlan(rec(), [bc(t, { commits: [{ sha: 'aaaaaaa111', at: '2026-12-04T09:00:00Z' }] })]), [], 'a commit from before their review');
  assert.deepEqual(rerequestPlan(rec(), [bc(t)]), [], 'a sha not on the PR');
  assert.equal(rerequestPlan(rec(), [bc(t, { commits: [{ sha: 'aaaaaaa111', at: '2026-12-04T11:00:00Z' }] })]).length, 1);
});

test('a reviewer with one fixed thread and one "no change" thread is skipped: that one needs a person', () => {
  const t = [{ by: 'reviewer-bc', resolved: false, lastBy: 'alex', lastBody: FIXED }, { by: 'reviewer-bc', resolved: false, lastBy: 'alex', lastBody: 'Intentional, see the spec.' }];
  assert.deepEqual(rerequestPlan(rec(), [bc(t)]), []);
});

test('a review body counts as answered only when the reply after it cites a fixing commit', () => {
  const body = [{ ...review('reviewer-bc', 'COMMENTED', '2026-12-04T10:00:00Z'), body: 'Concerns about the sync order.' }];
  const at = '2026-12-04T13:00:00Z';
  assert.deepEqual(rerequestPlan(rec(), [pr({ author: 'alex', reviews: body, comments: [{ by: 'alex', at, body: 'We keep the order; it matches the import.' }] })]), []);
  assert.equal(rerequestPlan(rec(), [pr({ author: 'alex', reviews: body, comments: [{ by: 'alex', at, body: FIXED }] })]).length, 1);
});

// W-1061: #9185's shape. Jon asked for changes in four rounds; 24 of his 25 threads were answered with fixes made before
// his latest review, and the one from his latest round cites a commit after it. He was never re-requested.
const ROUNDS = ['2026-12-03T20:49:07Z', '2026-12-04T00:00:23Z', '2026-12-07T18:49:16Z', '2026-12-08T20:23:06Z'];
const rounds = (threads, over = {}) => pr({ author: 'alex', reviews: ROUNDS.map(at => review('reviewer-jm', 'CHANGES_REQUESTED', at)), threads,
  commits: [{ sha: 'aaaaaaa111', at: '2026-12-05T00:00:00Z' }, { sha: 'ccccccc222', at: '2026-12-08T00:00:00Z' }, { sha: FIX, at: '2026-12-09T00:00:00Z' }], ...over });
const older = [{ by: 'reviewer-jm', at: '2026-12-03T20:49:00Z', resolved: true, lastBy: 'alex', lastBody: 'Fixed in aaaaaaa.' },
  { by: 'reviewer-jm', at: '2026-12-07T18:49:00Z', resolved: false, lastBy: 'alex', lastBody: 'Fixed in ccccccc.' }];
const latestRound = { by: 'reviewer-jm', at: '2026-12-08T20:23:00Z', resolved: false, lastBy: 'alex' };

test("each thread is judged by the round that opened it: earlier rounds' fixes predate the latest review and still count", () => {
  const plan = rerequestPlan(rec(), [rounds([...older, { ...latestRound, lastBody: FIXED }])], { now: Date.parse('2026-12-11T12:00:00Z') });
  assert.deepEqual(plan.map(r => [r.reviewer, r.reviewAt]), [['reviewer-jm', ROUNDS[3]]]);
});

test("the latest round's threads still need a fix made after it, and an earlier round's still need the author's last word", () => {
  const skipped = [];
  assert.deepEqual(rerequestPlan(rec(), [rounds([...older, { ...latestRound, lastBody: 'Fixed in ccccccc.' }])], { skipped }), []);
  assert.match(skipped[0].why, /latest-round/);
  assert.deepEqual(rerequestPlan(rec(), [rounds([{ ...older[0], lastBy: 'reviewer-jm' }, { ...latestRound, lastBody: FIXED }])]), [], 'an earlier thread with their last word');
  assert.deepEqual(rerequestPlan(rec(), [rounds([{ ...latestRound, at: undefined, lastBody: 'Fixed in aaaaaaa.' }])]), [], 'a thread with no open time counts as the latest round');
});

test('a reviewer skipped for a missing answer is reported with the round and why, so a silent miss shows in the log', () => {
  const skipped = [];
  rerequestPlan(rec(), [rounds([{ ...latestRound, lastBy: 'reviewer-jm' }])], { skipped });
  assert.deepEqual(skipped.map(s => [s.work, s.reviewer, s.reviewAt]), [['W-1', 'reviewer-jm', ROUNDS[3]]]);
  assert.match(skipped[0].why, /no reply from the author/);
});
