import { DEFAULT_REPO } from '../core/work.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prKey, isPrUnit, unitsOf, groupIndex } from '../core/units.mjs';

const PR = n => `https://github.com/acme-org/app/pull/${n}`;
const works = {
  'W-86': { id: 'W-86', kind: 'pr-feedback', source: { type: 'pr', key: 'app-8244' }, links: { pr: PR(8244) } },
  'W-75': { id: 'W-75', kind: 'build', source: { type: 'agent' }, links: { pr: PR(8355) } },
  'W-60': { id: 'W-60', kind: 'build', source: { type: 'teamwork', key: 'tw-1' }, links: { pr: PR(8244) } },
  'W-85': { id: 'W-85', kind: 'build', source: { type: 'teamwork', key: 'tw-2' }, links: {}, related: [{ to: 'W-86', kind: 'same-work' }] },
  'W-44': { id: 'W-44', kind: 'build', source: { type: 'teamwork', key: 'tw-3' }, links: { pr: PR(8244) }, coverage: { state: 'open-pr', prs: [{ url: PR(8355) }] } },
  'W-41': { id: 'W-41', kind: 'build', source: { type: 'teamwork', key: 'tw-4' }, links: { pr: PR(8239) } },
  'W-9': { id: 'W-9', kind: 'build', source: { type: 'teamwork', key: 'tw-5' }, links: {} },
  'W-120': { id: 'W-120', kind: 'build', source: { type: 'agent' }, links: {}, parent: 'W-86' },
};
const bySource = { 'app-8244': 'W-86', 'app-8355': 'W-75', 'app-8239': 'W-41' };

test('a PR unit is the PR-shaped record holding the PR; a task holding a PR key is not one', () => {
  assert.equal(prKey(PR(8244)), 'app-8244');
  assert.deepEqual(['W-86', 'W-75', 'W-60', 'W-41'].map(id => isPrUnit(works[id], bySource)), [true, true, false, false]);
});

test('a task belongs to every PR it is implemented in: link, open-pr coverage or same-work', () => {
  assert.deepEqual(unitsOf(works['W-60'], works, bySource), ['W-86']);
  assert.deepEqual(unitsOf(works['W-85'], works, bySource), ['W-86']);
  assert.deepEqual(unitsOf(works['W-44'], works, bySource).sort(), ['W-75', 'W-86']);
  assert.deepEqual(unitsOf(works['W-9'], works, bySource), [], 'no PR yet: its own card');
  assert.deepEqual(unitsOf(works['W-86'], works, bySource), [], 'a unit is never a member');
});

test('the group index lists each unit\'s members and children once', () => {
  const g = groupIndex(works, bySource);
  assert.deepEqual(g.members['W-86'].sort(), ['W-44', 'W-60', 'W-85']);
  assert.deepEqual(g.members['W-75'], ['W-44']);
  assert.deepEqual(g.children['W-86'], ['W-120']);
  assert.deepEqual(g.unitsOf['W-44'].sort(), ['W-75', 'W-86']);
});

import { mergeCloses, mergeCommands } from '../core/units.mjs';
test('a merged PR closes its unit; a task closes only when every PR it is in has merged', () => {
  const pr = { [PR(8244)]: 'MERGED', [PR(8355)]: 'OPEN' };
  const close = (ws, extra = {}) => mergeCloses(ws, bySource, { prState: u => pr[u] || null, openQuestions: id => extra.q?.[id] || 0, track: w => /mutation/.test(w.links?.branch || '') ? 'mutation' : 'stream' }).map(c => c.id).sort();
  assert.deepEqual(close(works), ['W-60', 'W-85', 'W-86'], 'W-44 is also in the still-open #8355');
  pr[PR(8355)] = 'MERGED';
  assert.ok(close(works).includes('W-44'));
  assert.ok(!close({ ...works, 'W-86': { ...works['W-86'], phase: 'done' } }).includes('W-86'));
});

test("Alex merging past a wait or an open question closes the record and names what was outstanding; partial coverage is raised instead (W-248)", () => {
  const pr = { [PR(8244)]: 'MERGED', [PR(8355)]: 'OPEN' };
  const run = (ws, q = {}) => mergeCloses(ws, bySource, { prState: u => pr[u] || null, openQuestions: id => q[id] || 0, track: () => 'stream' });
  const waited = run({ ...works, 'W-60': { ...works['W-60'], waitingOn: { who: 'QA', what: 'a test pass' } } }, { 'W-85': 1 });
  assert.match(waited.find(c => c.id === 'W-60').outstanding.join(' '), /QA: a test pass/);
  assert.match(waited.find(c => c.id === 'W-85').outstanding.join(' '), /1 open question/);
  const partial = run({ ...works, 'W-60': { ...works['W-60'], coverage: { state: 'partial' } } }).find(c => c.id === 'W-60');
  assert.equal(partial.raise, true, 'work left beyond the PR: Alex hears, the record stays open');
});

test('a task record that holds its own PR, with no PR record of its own, closes when that PR merges (W-149 #8487)', () => {
  const ws = { 'W-149': { id: 'W-149', phase: 'fixes', source: { type: 'teamwork', key: 'tw-1' }, links: { pr: PR(8487) } } };
  const run = state => mergeCloses(ws, { 'tw-1': 'W-149', 'app-8487': 'W-149' }, { prState: u => state, openQuestions: () => 0, track: () => 'stream' });
  assert.deepEqual(run('MERGED').map(c => [c.id, c.prs]), [['W-149', [PR(8487)]]]);
  assert.deepEqual(run('OPEN'), []);
});

import { holdReleases } from '../core/units.mjs';
test('a merge hold is released when its PR merges, and only then', () => {
  const ws = { 'W-1': { id: 'W-1', phase: 'intake', repo: null, externalDeps: [{ pr: '#8606' }, { text: 'a person' }] }, 'W-2': { id: 'W-2', phase: 'done', externalDeps: [{ pr: '#8606' }] } };
  const url = `https://github.com/acme-org/${DEFAULT_REPO}/pull/8606`;
  assert.deepEqual(holdReleases(ws, 'acme-org').urls, [url]);
  assert.deepEqual(holdReleases(ws, 'acme-org', u => (u === url ? 'MERGED' : null)).released, [{ id: 'W-1', pr: '#8606' }]);
  assert.deepEqual(holdReleases(ws, 'acme-org', () => 'OPEN').released, []);
  assert.deepEqual(holdReleases(ws, 'acme-org', () => 'CLOSED').released, []);
  assert.deepEqual(holdReleases(ws, 'acme-org', () => 'CLOSED').closed, [{ id: 'W-1', pr: '#8606' }], 'a PR closed unmerged is reported, never released');
});

import { questionHolds } from '../core/units.mjs';
test('a question hold is released when Alex answers, and reported (never released) when the question is closed unanswered', () => {
  const ws = { 'W-1': { id: 'W-1', phase: 'intake', externalDeps: [{ question: 'TB-7' }] }, 'W-2': { id: 'W-2', phase: 'intake', externalDeps: [{ question: 'TB-8' }] } };
  const qs = status => ({ 'TB-7': { status }, 'TB-8': { status: 'open' } });
  assert.deepEqual(questionHolds(ws, qs('answered')).released, [{ id: 'W-1', question: 'TB-7' }]);
  assert.deepEqual(questionHolds(ws, qs('open')).released, []);
  assert.deepEqual(questionHolds(ws, qs('superseded')).closed, [{ id: 'W-1', question: 'TB-7' }]);
  assert.deepEqual(questionHolds(ws, qs('superseded')).released, []);
});

import { watchedPrs } from '../core/units.mjs';
test('a shared merge needs the same current PR, explicit membership and a fresh merge for every covered PR (W-905)', () => {
  const shared = PR(9302), extra = PR(44);
  const ws = {
    owner: { id: 'owner', source: { type: 'teamwork' }, links: { pr: shared }, phase: 'done' },
    task: { id: 'task', source: { type: 'teamwork' }, links: { pr: shared }, phase: 'ready', related: [{ kind: 'same-work', to: 'owner' }],
      coverage: { state: 'open-pr', prs: [{ url: extra }] } },
  };
  const idx = { [prKey(shared)]: 'owner' };
  const states = { [shared]: 'MERGED' };
  const candidates = () => mergeCloses(ws, idx, { prState: u => states[u], openQuestions: () => 0, track: () => 'stream' });
  assert.deepEqual(watchedPrs(ws, idx), [shared, extra]);
  for (const state of [undefined, 'OPEN', 'CLOSED']) {
    states[extra] = state;
    assert.deepEqual(candidates(), []);
  }
  states[extra] = 'MERGED';
  const [candidate] = candidates();
  assert.deepEqual(candidate.prs, [shared, extra]);
  for (const prs of [[{ url: shared, state: 'MERGED' }], [{ url: shared, state: 'MERGED' }, { url: extra, state: 'OPEN' }]]) {
    assert.deepEqual(mergeCommands(candidate, prs, {}, true), []);
  }
  const replaced = PR(9176);
  ws.task.aliases = [prKey(replaced)];
  ws.task.coverage.prs.push({ url: replaced });
  states[replaced] = 'CLOSED';
  assert.deepEqual(candidates()[0].prs, [shared, extra], 'coverage from before the re-cut cannot strand the replacement');
  ws.task.coverage = { state: 'partial' };
  assert.equal(candidates()[0].raise, true);
  ws.owner.links.pr = PR(77);
  assert.deepEqual(candidates(), [], 'an alias on the owner is historical');
  ws.owner.links.pr = shared;
  ws.task.related = [];
  assert.deepEqual(candidates(), [], 'an unrelated record cannot claim the shared merge');
});

test("the poll reads every PR a live record's merge-close depends on, including a finished unit's (W-51: #8265's record was done, so the task never closed)", () => {
  const PR = n => `https://github.com/acme-org/app/pull/${n}`;
  const ws = { 'W-51': { id: 'W-51', phase: 'awaiting_human_approval', links: { pr: PR(8282) }, coverage: { state: 'open-pr', prs: [{ url: PR(8265) }, { url: PR(8282) }] } }, 'W-99': { id: 'W-99', phase: 'done', parent: 'W-51', links: { pr: PR(8282) }, source: { type: 'pr', key: 'app-8282' } },
    'W-101': { id: 'W-101', phase: 'done', parent: 'W-51', links: { pr: PR(8265) }, source: { type: 'pr', key: 'app-8265' } }, 'W-7': { id: 'W-7', phase: 'done', links: { pr: PR(1) } } };
  const bySource = { 'app-8282': 'W-99', 'app-8265': 'W-101' };
  assert.deepEqual(watchedPrs(ws, bySource).sort(), [PR(8265), PR(8282)]);
});

import { derivedCtx } from '../core/store.mjs';
test('a job parked on a PR clears only once that PR merges, and the PR is polled (W-317 phase 2)', () => {
  const url = `https://github.com/acme-org/${DEFAULT_REPO}/pull/8606`;
  const job = waitingOn => ({ id: 'W-1', phase: 'implementation', assignments: [{ id: 'R1', kind: 'implementation', status: 'blocked', version: 2, waitingOn }] });
  const state = waitingOn => ({ work: { 'W-1': job(waitingOn) }, questions: {} });
  const cleared = (waitingOn, prState) => derivedCtx(state(waitingOn), 'W-1', { owner: 'acme-org', prState })?.parked[0];
  assert.equal(cleared('#8606', u => (u === url ? 'MERGED' : null)).cleared, true);
  assert.match(cleared('#8606', u => (u === url ? 'MERGED' : null)).why, /#8606 merged/);
  assert.equal(cleared(url, u => (u === url ? 'MERGED' : null)).cleared, true, 'a full PR URL works too');
  assert.equal(cleared('#8606', () => 'OPEN').cleared, false, 'still open: stays parked');
  assert.equal(cleared('#8606', () => 'CLOSED').cleared, false, 'closed unmerged never releases');
  assert.equal(cleared('#8606').cleared, false, 'no fresh PR read: stays parked');
  assert.deepEqual(holdReleases({ 'W-1': job('#8606') }, 'acme-org').urls, [url], 'the poll reads the PR it waits on');
});

import { reviewsDue } from '../core/units.mjs';
test('a hold whose review date passed is due for its reviewer; it is never released (W-317 phase 4)', () => {
  const held = (id, by, phase = 'intake') => ({ id, phase, externalDeps: [{ ref: `review ${by}`, review: { by, reviewer: 'board lead' }, text: `review by ${by} (board lead)` }] });
  const ws = { 'W-1': held('W-1', '2026-11-08'), 'W-2': held('W-2', '2026-11-20'), 'W-3': held('W-3', '2026-11-01', 'done') };
  assert.deepEqual(reviewsDue(ws, '2026-11-09T10:00:00Z'), [{ id: 'W-1', by: '2026-11-08', reviewer: 'board lead' }]);
});

import { contradictions } from '../core/units.mjs';
test('the audit names each contradiction once per record and kind, with evidence and a next action (W-317 phase 5)', () => {
  const now = '2026-11-10T12:00:00.000Z', old = '2026-11-09T00:00:00.000Z', PR = 'https://github.com/o/r/pull/1';
  const state = {
    work: {
      'W-1': { id: 'W-1', phase: 'awaiting_human_approval', links: { pr: PR }, updatedAt: now, updates: [] },
      'W-2': { id: 'W-2', phase: 'implementation', updatedAt: old, updates: [], assignments: [{ id: 'R1', status: 'blocked', version: 3, waitingOn: 'TB-9', at: old }] },
      'W-3': { id: 'W-3', kind: 'factory', phase: 'intake', updatedAt: old, updates: [{ at: old, text: 'Fixed in 3fd21f7, suite green' }] },
      'W-4': { id: 'W-4', phase: 'implementation', updatedAt: old, updates: [{ at: old, text: 'started' }], assignments: [{ id: 'R2', status: 'started', at: old }] },
      'W-5': { id: 'W-5', phase: 'implementation', updatedAt: now, updates: [{ at: now, text: 'checkpoint' }], assignments: [{ id: 'R1', status: 'started', at: old }] },
      'W-6': { id: 'W-6', phase: 'done', links: { pr: PR }, updatedAt: old, updates: [] },
    },
    questions: { 'TB-9': { status: 'answered' } },
    messages: { 'M-1': { about: { resume: 'W-2/R1/v3' }, at: old } },
  };
  const got = contradictions(state, { prState: u => (u === PR ? 'MERGED' : null), now });
  assert.deepEqual(got.map(c => `${c.kind}/${c.id}`).sort(), ['answered-still-blocked/W-2', 'factory-fix-open/W-3', 'merged-awaiting/W-1', 'started-silent/W-4']);
  for (const c of got) assert.ok(c.evidence && c.next, `${c.kind} carries evidence and a next action`);
  assert.deepEqual(contradictions(state, { now }).map(c => c.kind).includes('merged-awaiting'), false, 'no fresh PR read: no merge claim');
});

test('a job blocked on a record that finished, with no resume sent, reaches the lead once it has waited past the limit (W-1294: W-708 R50 on W-652)', async () => {
  const { derivedCtx } = await import('../core/store.mjs');
  const blockedAt = '2026-12-16T22:14:51.539Z', doneAt = '2026-12-17T16:59:00.000Z';
  const job = (id, extra = {}) => ({ id, phase: 'fixes', stream: 'sup: stream-2', updatedAt: blockedAt, updates: [], findings: [],
    assignments: [{ id: 'R50', kind: 'fixes', status: 'blocked', version: 2, waitingOn: 'W-652', at: blockedAt, history: [{ status: 'queued', at: blockedAt }] }], ...extra });
  const state = {
    work: { 'W-652': { id: 'W-652', kind: 'factory', phase: 'done', updatedAt: doneAt, updates: [] }, 'W-708': job('W-708', { requests: [{ id: 'R50', type: 'fixes', findings: ['F99'] }], findings: [{ id: 'F99', status: 'open' }, { id: 'F100', status: 'open', text: 'The spec changed after R49 was briefed' }] }), 'W-9': job('W-9') },
    questions: {}, messages: { 'M-1': { about: { resume: 'W-9/R50/v2' }, at: doneAt } },
  };
  const audit = now => contradictions(state, { now, parkedOf: id => derivedCtx(state, id).parked }).filter(c => c.kind === 'cleared-not-resumed');
  assert.deepEqual(audit('2026-12-17T18:00:00.000Z'), [], 'cleared an hour ago: still within the limit');
  const [c, ...rest] = audit('2026-12-17T19:00:00.000Z');
  assert.deepEqual(rest, [], 'a job told to resume is the other check');
  assert.equal(c.id, 'W-708');
  assert.match(c.evidence, /R50 \(fixes\) has been blocked on W-652 since 2026-12-16T22:14:51.539Z; that cleared by 2026-12-17T16:59:00.000Z/);
  assert.match(c.evidence, /Open findings its brief predates: F100$/);
  assert.match(c.next, /sup: stream-2 resume it now, or cancel it/);
  state.work['W-652'].phase = 'implementation';
  assert.deepEqual(audit('2026-12-17T19:00:00.000Z'), [], 'a blocker still open is no contradiction');
});

test('a job blocked on a wait nothing in the factory clears reaches the lead after twelve hours, with the CI rerun path when it waits on CI (W-1294: W-1000 R6)', async () => {
  const { derivedCtx } = await import('../core/store.mjs');
  const blockedAt = '2026-12-17T22:34:54.297Z';
  const rec = (waitingOn, extra = {}) => ({ id: 'W-1000', phase: 'fixes', stream: 'sup: stream-2', updatedAt: blockedAt, updates: [],
    findings: [{ id: 'F7', status: 'open', source: { type: 'ci', head: '2f5d447' } }],
    assignments: [{ id: 'R6', kind: 'fixes', status: 'blocked', version: 2, waitingOn, at: '2026-12-17T22:31:26.874Z', history: [{ status: 'started', at: blockedAt }] }], ...extra });
  const audit = (w, now = '2026-12-18T11:00:00.000Z') => { const state = { questions: { 'DQ-9': { status: 'open' } }, messages: {}, work: { [w.id]: w } };
    return contradictions(state, { now, parkedOf: id => derivedCtx(state, id).parked }).filter(c => c.kind === 'blocked-unwatched'); };
  const wait = 'Same-head CircleCI result for F7 at 2f5d447';
  assert.deepEqual(audit(rec(wait), '2026-12-18T10:00:00.000Z'), [], 'blocked under twelve hours: within the limit');
  const [c] = audit(rec(wait));
  assert.match(c.evidence, /R6 \(fixes\) has been blocked since 2026-12-17T22:34:54.297Z on "Same-head CircleCI result for F7 at 2f5d447", which nothing the factory watches will clear/);
  assert.match(c.next, /nothing reruns CI at this head on its own: have sup: stream-2 fix F7, or, for a flake, park it on Alex \(actor alex\) with the CircleCI workflow link: he starts the rerun \(DQ-389 c\)/);
  assert.equal(c.key, 'blocked-unwatched/W-1000/R6/v2');
  assert.match(audit(rec('the designer to reply'))[0].next, /re-block it on what clears it \(a DQ, a W-n or a PR\), resume it, or cancel it/);
  for (const watched of ['DQ-9', 'W-652', '#9318', 'its stream recycle', 'a vendor safety stop'])
    assert.deepEqual(audit(rec(watched)), [], `${watched} is cleared by the factory, so it is not stuck`);
  const onAlex = rec('Alex to rerun CircleCI at d05ae92 for F29');
  onAlex.assignments[0].waitingActor = 'alex';
  assert.deepEqual(audit(onAlex), [], 'a wait parked on Alex is on his list, so the lead has nothing to chase (W-1546)');
});

test('a conflict open past two hours with no round running reaches the lead, once per finding (W-1300: #9485 on W-1003)', () => {
  const opened = '2026-12-17T22:37:09.608Z';
  const rec = (extra = {}) => ({ id: 'W-1003', phase: 'fixes', stream: 'sup: stream-2', updatedAt: opened, updates: [], links: { pr: 'https://github.com/acme/app/pull/9485' },
    findings: [{ id: 'F10', status: 'open', source: { type: 'conflict', head: '2c1e72b', at: opened } }], assignments: [], ...extra });
  const audit = (w, now = '2026-12-18T00:40:00.000Z') => contradictions({ questions: {}, messages: {}, work: { [w.id]: w } }, { now }).filter(c => c.kind === 'conflict-open');
  assert.deepEqual(audit(rec(), '2026-12-17T23:40:00.000Z'), [], 'an hour old: within the limit');
  const [c] = audit(rec());
  assert.match(c.evidence, /F10 \(https:\/\/github.com\/acme\/app\/pull\/9485 conflicts with main\) has been open since 2026-12-17T22:37:09.608Z with no round running/);
  assert.equal(c.key, 'conflict-open/W-1003/F10', 'the next conflict on the same record is news again');
  assert.deepEqual(audit(rec({ assignments: [{ id: 'R8', kind: 'fixes', status: 'started', at: opened }] })), [], 'a running round is on it');
  assert.deepEqual(audit(rec({ waitingOn: { who: 'project code-complete', what: 'the planning PR merges last' } })), [], 'a record parked on a recorded wait is already visible');
  assert.deepEqual(audit(rec({ findings: [{ id: 'F10', status: 'resolved', source: { type: 'conflict', head: '2c1e72b', at: opened } }] })), []);
});

test('the contradiction audit names a record once per kind, and leaves held factory records alone (review of 8fb142f)', () => {
  const now = '2026-11-10T12:00:00.000Z', old = '2026-11-09T00:00:00.000Z';
  const state = { questions: {}, messages: {}, work: {
    'W-1': { id: 'W-1', phase: 'implementation', updatedAt: old, updates: [], assignments: [{ id: 'R1', status: 'started', at: old }, { id: 'R2', kind: 'review', status: 'started', at: old }] },
    'W-2': { id: 'W-2', kind: 'factory', phase: 'intake', updatedAt: old, externalDeps: [{ ref: 'deferred product', deferred: 'product', text: 'deferred to product' }], updates: [{ at: old, text: 'seen at 8fb142f' }] },
  } };
  assert.deepEqual(contradictions(state, { now }).map(c => `${c.kind}/${c.id}`), ['started-silent/W-1']);
});

test('the audit names a closed record that still has a live job (W-383)', () => {
  const state = { questions: {}, messages: {}, work: { 'W-128': { id: 'W-128', phase: 'done', updatedAt: '2026-11-02T00:00:00.000Z', updates: [], assignments: [{ id: 'R1', status: 'started', at: '2026-10-30T00:00:00.000Z' }] } } };
  assert.deepEqual(contradictions(state, { now: '2026-11-10T23:00:00.000Z' }).map(c => `${c.kind}/${c.id}`), ['closed-with-live-job/W-128']);
});

test("the board developer can mark two records as the same work, so a follow-up filed beside a PR's record closes when that PR merges (W-418: W-415 beside W-234 on teamwork-mini #1)", async () => {
  const { openStore } = await import('../core/store.mjs');
  const { commandsFor } = await import('../core/actions.mjs');
  const { sourceIndex } = await import('../core/correlate.mjs');
  const s = openStore(':memory:'), c = { now: '2026-11-11T22:00:00.000Z', by: 'triage board worker' };
  const PR1 = 'https://github.com/alexbatesdev/teamwork-mini-mcp/pull/1';
  const owner = s.append({ kind: 'create', payload: { title: 'add create_task', source: { type: 'agent', by: 'local-head' }, links: { pr: PR1 } } }, c).id;
  const follow = s.append({ kind: 'create', payload: { title: 'drop the tool' } }, c).id;
  s.appendAll(commandsFor('relate', { work: follow, to: owner, note: 'its work is on #1' }), c);
  const bySource = Object.fromEntries(sourceIndex(s.state));
  const ids = mergeCloses(s.state.work, bySource, { prState: u => u === PR1 ? 'MERGED' : null, openQuestions: () => 0, track: () => 'stream' }).map(x => x.id).sort();
  assert.deepEqual(ids, [owner, follow].sort());
  assert.throws(() => commandsFor('relate', { work: follow }), /to/);
});

test('a record parked with waitingOn a PR is released when it merges and reported when it closes (W-436: W-422 sat on merged #8722)', () => {
  const works = { 'W-422': { id: 'W-422', phase: 'ready', repo: 'app', links: {}, externalDeps: [], assignments: [], waitingOn: { who: '#8722', what: 'close no-change once it merges', by: 'sup: stream-2' } },
    'W-9': { id: 'W-9', phase: 'ready', links: {}, externalDeps: [], assignments: [], waitingOn: { who: 'QA owner', what: 'x', by: 'sup: s1' } } };
  const url = 'https://github.com/acme-org/app/pull/8722';
  const r = holdReleases(works, 'acme-org', u => u === url ? 'MERGED' : null);
  assert.ok(r.urls.includes(url), 'the PR is read');
  assert.deepEqual(r.waitsMerged, [{ id: 'W-422', pr: '#8722', to: 'sup: stream-2' }]);
  assert.deepEqual(holdReleases(works, 'acme-org', u => u === url ? 'CLOSED' : null).waitsClosed, [{ id: 'W-422', pr: '#8722', to: 'sup: stream-2' }]);
});

test("a job parked for its stream's disk recycle clears once the recycled notice comes after the park, and resumes ahead of other parked work (W-571)", async () => {
  const { autoDispatchPlan } = await import('../core/dispatch.mjs');
  const S = 'sup: s2';
  const job = (id, waitingOn, parkedAt) => ({ id, phase: 'fixes', stream: S, owner: S, streamPin: { by: 't' }, title: 'x', priority: 3, openQuestions: 0, openDeps: [], externalDeps: [], requests: [], links: {},
    assignments: [{ id: 'R1', kind: 'fixes', status: 'blocked', version: 3, waitingOn, history: [{ status: 'started', at: parkedAt }] }] });
  const state = msgs => ({ work: { 'W-77': job('W-77', 'worker startup sign-in and latest recycle clearance', '2026-11-19T17:14:40Z'), 'W-494': job('W-494', 'TB-255', '2026-11-19T10:00:00Z') },
    questions: { 'TB-255': { status: 'answered' } }, messages: msgs });
  const before = derivedCtx(state({}), 'W-77').parked[0];
  assert.equal(before.cleared, false, 'no recycle yet');
  const old = { m1: { to: S, about: { recycled: 'box/t0' }, at: '2026-11-19T17:13:46Z' } };
  assert.equal(derivedCtx(state(old), 'W-77').parked[0].cleared, false, 'a recycle before the park does not count');
  const done = { m2: { to: S, about: { recycled: 'box/t1' }, at: '2026-11-19T17:16:00Z' } };
  const p = derivedCtx(state(done), 'W-77').parked[0];
  assert.deepEqual([p.cleared, p.recycle], [true, true]);
  const s = state(done), views = Object.values(s.work).map(w => ({ ...w, ...derivedCtx(s, w.id) }));
  const plan = autoDispatchPlan(views, { supervisors: { [S]: {} } }).filter(x => x.action === 'resume');
  assert.deepEqual(plan.map(x => x.id), ['W-77'], 'the recycled job takes the free stream; W-494 resumes next');
});

test('a record waiting for approval whose PR closed unmerged, with nothing running, leaves the wait: it is withdrawn naming the PR (W-571)', async () => {
  const { closedPrWithdrawals } = await import('../core/units.mjs');
  const { openStore } = await import('../core/store.mjs');
  const url = 'https://github.com/acme-org/app/pull/7';
  const rec = (over = {}) => ({ id: 'W-1', phase: 'awaiting_human_approval', links: { pr: url }, assignments: [{ id: 'R1', status: 'done' }], ...over });
  const prs = state => new Map([[url, { url, state }]]);
  assert.deepEqual(closedPrWithdrawals({ 'W-1': rec() }, prs('CLOSED')).map(x => x.work), ['W-1']);
  assert.deepEqual(closedPrWithdrawals({ 'W-1': rec() }, prs('OPEN')), []);
  assert.deepEqual(closedPrWithdrawals({ 'W-1': rec() }, prs('MERGED')), [], 'a merge closes it the merge way');
  assert.deepEqual(closedPrWithdrawals({ 'W-1': rec({ assignments: [{ id: 'R2', status: 'started' }] }) }, prs('CLOSED')), [], 'a job still running is left alone');
  assert.deepEqual(closedPrWithdrawals({ 'W-1': rec({ phase: 'fixes' }) }, prs('CLOSED')), [], 'only the approval wait');
  assert.deepEqual(closedPrWithdrawals({ 'W-1': rec({ waitingOn: { who: 'the customer' } }) }, prs('CLOSED')), [], 'a record someone put on hold stays (W-440)');
  assert.deepEqual(closedPrWithdrawals({ 'W-1': rec({ externalDeps: [{ text: 'hold' }] }) }, prs('CLOSED')), []);
  // The reducer takes the withdraw on GitHub's closed read, as W-378 allows.
  const s = openStore(':memory:', { supervisors: [] });
  s.append({ kind: 'create', payload: { title: 'x' } }, { now: '2026-11-19T18:00:00Z', by: 't' });
  Object.assign(s.state.work['W-1'], { phase: 'awaiting_human_approval', links: { pr: url }, assignments: [{ id: 'R1', status: 'done' }] });
  const [x] = closedPrWithdrawals(s.state.work, prs('CLOSED'));
  s.append(x.cmd, { now: '2026-11-19T18:01:00Z', by: 'factory (closed PR)', prState: { url, state: 'CLOSED' } });
  assert.equal(s.state.work['W-1'].phase, 'cancelled');
  assert.match(s.state.work['W-1'].completion.withdrawn, /#7 was closed on GitHub without merging/);
});

test('a hold deferred to product with no review date of its own comes due for the factory lead two weeks after it was set (W-785: W-465, W-755)', async () => {
  const { reviewsDue } = await import('../core/units.mjs');
  const w = { id: 'W-755', phase: 'intake', externalDeps: [{ ref: 'deferred product', deferred: 'product', text: 'deferred to product', at: '2026-11-18T12:00:00Z' }] };
  assert.deepEqual(reviewsDue({ [w.id]: w }, '2026-12-01T10:00:00Z', { lead: 'factory lead' }), [], 'inside two weeks');
  assert.deepEqual(reviewsDue({ [w.id]: w }, '2026-12-03T10:00:00Z', { lead: 'factory lead' }), [{ id: 'W-755', by: '2026-12-02', reviewer: 'factory lead', deferred: 'product' }]);
  const dated = { ...w, externalDeps: [...w.externalDeps, { review: { by: '2026-12-20', reviewer: 'local-head' } }] };
  assert.deepEqual(reviewsDue({ [w.id]: dated }, '2026-12-03T10:00:00Z'), [], 'its own review date wins');
});

test('a park waiting only on a factory restart clears once the running server has the commits it names, or started after it (W-785)', async () => {
  const { staleRestartParks } = await import('../core/units.mjs');
  const park = (id, who, at = '2026-11-21T00:00:00Z') => ({ id, phase: 'ready', waitingOn: { who, what: 'Fixed.', at } });
  const ws = Object.fromEntries([park('W-641', 'factory restart to load 6e30355'), park('W-783', 'next factory restart (loads edb8a69)'), park('W-651', 'factory restart'),
    park('W-900', 'factory restart', '2026-12-04T00:00:00Z'), park('W-639', 'Alex: factory restart to load 499ae0c, then config.prThreadQuestions.enabled true'),
    park('W-673', 'Alex restarts local-head fresh with --agent local-head (Main pane)'), park('W-678', 'factory server restart, and Alex runs ~/Code/plans/x.sh')].map(w => [w.id, w]));
  const got = staleRestartParks(ws, { boot: '2026-12-03T22:18:55Z', known: x => ['6e30355', 'edb8a69', '499ae0c'].includes(x), live: x => x !== 'edb8a69' }).map(p => p.id);
  assert.deepEqual(got, ['W-641', 'W-651'], 'not: a commit not yet live, a park newer than the server, or one that also waits on someone');
});

test('an active record whose PR closed unmerged gets one close-or-keep question for Alex (W-785: W-311 #8472)', async () => {
  const { closedPrAsks } = await import('../core/units.mjs');
  const pr = 'https://github.com/acme-org/app/pull/8472', w = { id: 'W-311', phase: 'intake', title: 'Old fix', links: { pr }, assignments: [] };
  const [c] = closedPrAsks({ [w.id]: w }, new Map([[pr, { state: 'CLOSED' }]]));
  assert.equal(c.kind, 'ask');
  assert.match(c.payload.title, /W-311 .*#8472 was closed unmerged\. Close the record\?/);
  assert.deepEqual(closedPrAsks({ [w.id]: w }, new Map([[pr, { state: 'CLOSED' }]]), { 'TB-1': { item: `closed-pr:${pr}` } }), [], 'asked once');
  assert.deepEqual(closedPrAsks({ [w.id]: { ...w, phase: 'awaiting_human_approval' } }, new Map([[pr, { state: 'CLOSED' }]])), [], 'the approval wait withdraws instead (W-571)');
  assert.deepEqual(closedPrAsks({ [w.id]: w }, new Map([[pr, { state: 'MERGED' }]])), []);
});

test("a park on another seat's restart is not a factory restart park, even when it names the factory (W-791: cleared at 16:40Z)", async () => {
  const { staleRestartParks } = await import('../core/units.mjs');
  const parked = who => staleRestartParks({ a: { id: 'W-1', phase: 'ready', waitingOn: { who, at: '2026-12-04T10:00:00Z' } } }, { boot: '2026-12-04T16:40:00Z', known: () => false, live: () => true }).length;
  assert.equal(parked('the next fresh restart of a stream supervisor by the factory'), 0);
  assert.equal(parked('next factory restart'), 1);
  assert.equal(parked('restart of the factory server'), 1);
});
