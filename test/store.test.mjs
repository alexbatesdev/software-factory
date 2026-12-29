import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, replayCheck, readEvents } from '../core/store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { headCommands } from '../core/observe.mjs';

const ctx = (over = {}) => ({ now: '2026-10-30T12:00:00.000Z', by: 'test', ...over });
const build = { kind: 'create', payload: { title: 'Fix the thing', kind: 'build', criteria: ['Thing is fixed'] } };
const ev = (target, payload, eventId) => ({ kind: 'event', target, payload, eventId });
const ask = (s, work) => s.append({ kind: 'import', target: `questions/TB-${work}`, payload: { title: 'Which?', status: 'open', work } }, ctx());

test('a reopened store replays to the state it decided, including spawned records', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'sf-store-')), 'factory.db');
  const s = openStore(path);
  const { id } = s.append(build, ctx());
  for (const to of ['ready', 'queued', 'implementation']) s.append(ev(id, { type: 'transition', to, owner: 'sbx: stream-1' }), ctx());
  s.append(ev(id, { type: 'discovery', text: 'Out of scope thing' }), ctx({ now: '2026-10-30T12:05:00.000Z' }));
  s.append(ev(id, { type: 'implementation_done', head: 'abc1234' }), ctx());
  const decided = structuredClone(s.state);
  s.close();

  const again = openStore(path);
  assert.deepEqual(again.state, decided);
  assert.deepEqual(Object.keys(again.state.work), ['W-1', 'W-2']);
  assert.equal(again.state.work['W-2'].proposedFrom, 'W-1');
});

test('a repeated event id is applied once', () => {
  const s = openStore();
  const { id } = s.append(build, ctx());
  s.append(ev(id, { type: 'note', text: 'hello' }, 'evt-1'), ctx());
  assert.equal(s.append(ev(id, { type: 'note', text: 'hello' }, 'evt-1'), ctx()).duplicate, true);
  assert.equal(s.rows().length, 2);
});

test('a refused command writes nothing', () => {
  const s = openStore();
  const { id } = s.append(build, ctx());
  ask(s, id);
  const before = structuredClone(s.state);
  assert.throws(() => s.append(ev(id, { type: 'transition', to: 'ready' }), ctx()), /open question/);
  assert.equal(s.rows().length, 2);
  assert.deepEqual(s.state, before);
});

test('replay uses the observations stored on the row, not live data', () => {
  const s = openStore();
  const { id } = s.append(build, ctx());
  s.append({ kind: 'observe_head', target: id, payload: { sha: 'abc1234', via: 'github', isDraft: true } }, ctx({ standingWaiver: { by: 'Alex' }, liveOnly: 'dropped' }));
  assert.deepEqual(s.rows()[1].ctx, { now: '2026-10-30T12:00:00.000Z', by: 'test', standingWaiver: { by: 'Alex' } });
  assert.deepEqual(s.replay(), s.state);
});

test("a poll command's own observations reach the reducer: a new commit on a ready PR keeps the standing waiver", () => {
  const s = openStore(), pr = 'https://github.com/acmeapp/app/pull/8236';
  const { id } = s.append({ kind: 'create', payload: { title: 'PED', kind: 'build', criteria: ['x'], links: { pr } } }, ctx());
  const w = { ...s.state.work[id], phase: 'awaiting_human_approval', head: 'aaa1111', headVerified: { via: 'github', sha: 'aaa1111' },
    approvalWait: { head: 'aaa1111', prUrl: pr }, internalReviewWaivers: [{ head: 'aaa1111', prUrl: pr }] };
  s.append({ kind: 'import', target: `work/${id}`, payload: w }, ctx());
  const cmds = headCommands(s.state, new Map([['app:8236', { sha: 'bbb2222', isDraft: false }]]),
    { owner: 'acmeapp', now: '2026-11-04T18:21:33.000Z', standingWaiver: { by: 'Alex', reason: 'ready', authorization: 'standing' } });
  s.appendAll(cmds, ctx({ by: 'github' }));
  assert.deepEqual([s.state.work[id].phase, s.state.work[id].approvalWait?.head], ['awaiting_human_approval', 'bbb2222']);
  assert.deepEqual(s.replay().work[id].phase, 'awaiting_human_approval');
});

test("one record's question count never demotes another ready record", () => {
  const s = openStore();
  const a = s.append(build, ctx()).id;
  for (const p of [{ type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'transition', to: 'implementation', owner: 'sbx: stream-1' },
    { type: 'implementation_done', head: 'aaa1111' }, { type: 'review', head: 'aaa1111', by: 'reviewer', result: 'clean' },
    { type: 'check', name: 'suite', head: 'aaa1111', result: 'pass' }, { type: 'criterion', criterionId: 'C1', accepted: true, head: 'aaa1111' }]) s.append(ev(a, p), ctx());
  if (s.state.work[a].phase !== 'ready_for_human') s.append(ev(a, { type: 'mark_ready' }), ctx());
  assert.equal(s.state.work[a].phase, 'ready_for_human');
  const b = s.append(build, ctx()).id;
  ask(s, b);
  s.append(ev(b, { type: 'note', text: 'x' }), ctx());
  assert.equal(s.state.work[a].phase, 'ready_for_human');
});

test('a message stays open until the seat it is addressed to acks it', () => {
  const s = openStore();
  const { id } = s.append({ kind: 'message', payload: { to: 'sup: stream-1', work: 'W-1', about: { requests: ['W-1/R1'] }, text: 'R1 is queued' } }, ctx({ by: 'board' }));
  assert.equal(id, 'M-1');
  assert.throws(() => s.append({ kind: 'ack_message', target: id }, ctx({ by: 'local-head' })), /only that seat/);
  s.append({ kind: 'ack_message', target: id, payload: { outcome: 'received' } }, ctx({ by: 'sup: stream-1' }));
  assert.equal(s.state.messages[id].ackedBy, 'sup: stream-1');
  assert.deepEqual(s.replay(), s.state);
});

test('commands appended together land together or not at all', () => {
  const s = openStore();
  const { id } = s.append(build, ctx());
  assert.throws(() => s.appendAll([ev(id, { type: 'note', text: 'first' }), ev(id, { type: 'transition', to: 'done' })], ctx()), /done/);
  assert.equal(s.rows().length, 1);
  assert.equal(s.state.work[id].updates.length, 1);
});

test('a question asked on ready work sends it back to re-review', () => {
  const s = openStore();
  const a = s.append(build, ctx()).id;
  for (const p of [{ type: 'transition', to: 'ready' }, { type: 'transition', to: 'queued' }, { type: 'transition', to: 'implementation', owner: 'sbx: stream-1' },
    { type: 'implementation_done', head: 'aaa1111' }, { type: 'review', head: 'aaa1111', by: 'reviewer', result: 'clean' },
    { type: 'check', name: 'suite', head: 'aaa1111', result: 'pass' }, { type: 'criterion', criterionId: 'C1', accepted: true, head: 'aaa1111' }]) s.append(ev(a, p), ctx());
  if (s.state.work[a].phase !== 'ready_for_human') s.append(ev(a, { type: 'mark_ready' }), ctx());
  s.append({ kind: 'ask', payload: { title: 'Wait, which way?', work: a } }, ctx({ by: 'sup: stream-1' }));
  assert.equal(s.state.work[a].phase, 'rereview');
});

test("a question closed because Alex merged past it leaves Alex's queue with the reason (W-248)", () => {
  const s = openStore();
  const a = s.append(build, ctx()).id;
  s.append({ kind: 'ask', payload: { title: 'Which way?', work: a } }, ctx({ by: 'sup: stream-1' }));
  s.append({ kind: 'question_close', target: 'TB-1', payload: { note: 'Alex merged #1' } }, ctx({ by: 'poller (merged)' }));
  assert.deepEqual([s.state.questions['TB-1'].status, s.state.questions['TB-1'].verificationNote], ['superseded', 'Alex merged #1']);
  assert.throws(() => s.append({ kind: 'question_close', target: 'TB-1', payload: { note: 'again' } }, ctx()), /not open/);
});

test('a replay gives records the streams they were decided with, whatever the config says now', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'sf-store-')), 'factory.db');
  const s = openStore(path, { supervisors: ['sup: old'] });
  const { id } = s.append(build, ctx());
  s.append({ kind: 'update', target: id, payload: { owner: 'sup: old' } }, ctx());
  s.close();
  assert.equal(openStore(path, { supervisors: [] }).state.work[id].stream, 'sup: old');
});

test("a supervisor starting a round on another stream's record takes the record to its stream (W-777: W-671 R6)", () => {
  const A = 'sup: stream-2', B = 'sup: stream-1', at = { now: '2026-12-03T19:00:00.000Z' };
  const s = openStore(':memory:', { supervisors: [A, B] });
  const { id } = s.append(build, ctx(at));
  s.append({ kind: 'update', target: id, payload: { owner: A } }, ctx({ ...at, by: A }));
  assert.equal(s.state.work[id].stream, A);
  s.append({ kind: 'event', target: id, payload: { type: 'assign', assignmentId: 'R1', kind: 'implementation', owner: 'sbx: stream-1', status: 'started', evidence: 'brief' } }, ctx({ ...at, by: B }));
  assert.equal(s.state.work[id].stream, B);
  assert.match(s.state.work[id].updates.at(-1).text, /Stream moved from sup: stream-2 to sup: stream-1: it started R1/);
});

test("a job queued for another stream's supervisor takes the record to that stream, so it holds the right one (W-1394: W-1000 R7)", () => {
  const A = 'sup: stream-2', B = 'sup: stream-1', at = { now: '2026-12-29T02:00:00.000Z' };
  const s = openStore(':memory:', { supervisors: [A, B] });
  const { id } = s.append(build, ctx(at));
  s.append({ kind: 'update', target: id, payload: { owner: A } }, ctx({ ...at, by: A }));
  s.append({ kind: 'event', target: id, payload: { type: 'assign', assignmentId: 'R1', kind: 'fixes', owner: B, status: 'queued', evidence: 'brief' } }, ctx({ ...at, by: 'local-head' }));
  assert.equal(s.state.work[id].stream, B);
  s.append({ kind: 'event', target: id, payload: { type: 'assign', assignmentId: 'R2', kind: 'fixes', owner: 'sbx: stream-2', status: 'queued', supersedes: 'R1', expectedVersion: 1, evidence: 'brief' } }, ctx({ ...at, by: 'local-head' }));
  assert.equal(s.state.work[id].stream, B, 'a worker label is not a stream');
  assert.deepEqual(s.replay(), s.state);
});

test('acking a request closes the message that told the seat about it, so no wake follows', () => {
  const s = openStore();
  const { id } = s.append(build, ctx());
  for (const to of ['ready', 'queued']) s.append(ev(id, { type: 'transition', to }), ctx());
  const m = s.append({ kind: 'message', payload: { to: 'sup: stream-1', work: id, about: { requests: `${id}/R1` }, text: 'R1 is queued' } }, ctx({ by: 'board' })).id;
  s.append(ev(id, { type: 'ack', requestId: 'R1', outcome: 'received', by: 'sup: stream-1' }), ctx({ by: 'sup: stream-1' }));
  assert.equal(s.state.messages[m].ackedBy, 'sup: stream-1');
  assert.deepEqual(s.replay(), s.state);
});

test('a new record cannot link a PR another record already carries', () => {
  const s = openStore();
  const pr = 'https://github.com/acme-org/app/pull/8301';
  s.append({ kind: 'create', payload: { title: 'Poller record', links: { pr } } }, ctx());
  assert.throws(() => s.append({ kind: 'create', payload: { title: 'Manual record', links: { pr } } }, ctx()), /already belongs to W-1/);
  assert.deepEqual(Object.keys(s.state.work), ['W-1']);
});

test('triage moves an intake record to ready, or to clarification while a question is open', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = openStore();
  const a = s.append(build, ctx()).id, b = s.append(build, ctx()).id;
  ask(s, b);
  s.appendAll(commandsFor('triage', { work: a, bucket: 'ready', note: 'clear ACs' }), ctx({ by: 'board lead' }));
  s.appendAll(commandsFor('triage', { work: b, bucket: 'ready', note: 'clear ACs' }), ctx({ by: 'board lead' }));
  assert.deepEqual([s.state.work[a].phase, s.state.work[b].phase], ['ready', 'clarification']);
  assert.match(s.state.work[a].updates.at(-1).text, /Triaged ready by board lead: clear ACs/);
  assert.throws(() => commandsFor('triage', { work: a, bucket: 'queued' }), /ready, clarify, intake or close/);
});

test('a review that finishes after a fixes round opened still lands, and the record stays in fixes', () => {
  const s = openStore();
  const { id } = s.append(build, ctx());
  for (const to of ['ready', 'queued', 'implementation']) s.append(ev(id, { type: 'transition', to, owner: 'sbx: stream-1' }), ctx());
  s.append(ev(id, { type: 'implementation_done', head: 'aaa1111' }), ctx());
  s.append({ kind: 'observe_health', target: id, payload: { head: 'aaa1111', conflict: true } }, ctx({ by: 'github' }));
  assert.equal(s.state.work[id].phase, 'fixes');
  s.append(ev(id, { type: 'review', head: 'aaa1111', by: 'sbx: stream-1 internal-review', result: 'clean' }), ctx());
  assert.equal(s.state.work[id].reviews.at(-1).result, 'clean');
  assert.equal(s.state.work[id].phase, 'fixes');
});

test("absorb folds a poller's duplicate PR record into the record that built the PR", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const { sourceIndex } = await import('../core/correlate.mjs');
  const s = openStore();
  const pr = 'https://github.com/acme-org/app/pull/8487';
  const builder = s.append({ kind: 'create', payload: { title: 'Upgrade rubyzip', links: { pr } } }, ctx()).id;
  const dup = s.append({ kind: 'import', target: 'work/W-9', payload: { id: 'W-9', title: 'PR 8487', phase: 'intake', kind: 'pr-feedback', owner: 'sup: other', source: { type: 'pr', key: 'app-8487' }, links: { pr }, assignments: [], requests: [], updates: [], aliases: [], reviews: [], findings: [], checks: [] } }, ctx()).id;
  s.appendAll(commandsFor('absorb', { work: 'W-9', into: builder }), ctx({ by: 'triage board worker' }));
  assert.equal(s.state.work['W-9'].phase, 'cancelled');
  assert.equal(sourceIndex(s.state).get('app-8487'), builder);
  assert.ok(dup);
});

test("a review assignment leaves the record's owner as its supervisor", () => {
  const s = openStore();
  const { id } = s.append(build, ctx());
  for (const to of ['ready', 'queued', 'implementation']) s.append(ev(id, { type: 'transition', to, owner: 'sup: stream-1' }), ctx());
  s.append(ev(id, { type: 'implementation_done', head: 'aaa1111' }), ctx());
  s.append(ev(id, { type: 'assign', assignmentId: 'R2', kind: 'review', owner: 'sbx: stream-1', status: 'started', evidence: 'internal review' }), ctx({ by: 'sup: stream-1' }));
  assert.equal(s.state.work[id].owner, 'sup: stream-1');
});

test('a triaged record shows its verdict, and a factory record waits on the board developer', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const { boardView } = await import('../views/board.mjs');
  const s = openStore();
  const f = s.append({ kind: 'create', payload: { title: 'Board bug', kind: 'factory' } }, ctx()).id;
  s.appendAll(commandsFor('triage', { work: f, bucket: 'ready', note: 'clear' }), ctx({ by: 'board lead' }));
  const [card] = boardView(s.state, { supervisors: ['sup: stream-1'] });
  assert.equal(card.category, 'ready');
  assert.deepEqual([card.waiting.who, card.waiting.text], ['factory-developer', 'Waiting on the factory developer to fix it'], 'Alex 11-17: the seat is factory-developer');
});

test('resolve closes a factory record, or a manual one with no criteria, with a note; never PR work', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = openStore();
  const f = s.append({ kind: 'create', payload: { title: 'Board bug', kind: 'factory' } }, ctx()).id;
  const m = s.append({ kind: 'create', payload: { title: 'Guard script', kind: 'manual' } }, ctx()).id;
  const p = s.append({ ...build, payload: { ...build.payload, links: { pr: 'https://github.com/o/r/pull/1' } } }, ctx()).id;
  s.appendAll(commandsFor('resolve', { work: f, note: 'fixed in abc1234' }), ctx({ by: 'triage board worker' }));
  s.appendAll(commandsFor('resolve', { work: m, note: 'done by hand (Alex)' }), ctx({ by: 'triage board worker' }));
  assert.deepEqual([s.state.work[f].phase, s.state.work[m].phase], ['done', 'done']);
  assert.match(s.state.work[f].completion.note, /abc1234/);
  assert.throws(() => s.appendAll(commandsFor('resolve', { work: p, note: 'x' }), ctx()), /PR work/);
});

test('triage takes a proposed record too, and a record triaged to intake shows as parked with its note', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const { boardView } = await import('../views/board.mjs');
  const s = openStore();
  const p = s.append({ kind: 'create', payload: { title: 'A discovery', phase: 'proposed' } }, ctx()).id;
  const q = s.append(build, ctx()).id;
  s.appendAll(commandsFor('triage', { work: p, bucket: 'ready', note: 'clear follow-up' }), ctx({ by: 'board lead' }));
  s.appendAll(commandsFor('triage', { work: q, bucket: 'intake', note: 'tracked on W-9' }), ctx({ by: 'board lead' }));
  assert.equal(s.state.work[p].phase, 'ready');
  const card = boardView(s.state, { supervisors: [] }).find(c => c.id === q);
  assert.equal(card.category, 'parked');
  assert.equal(card.waiting.text, 'Parked by board lead: tracked on W-9');
});

test('a finished record is history even if it was once held out of triage', async () => {
  const { categoryOf } = await import('../views/category.mjs');
  assert.equal(categoryOf({ rec: { intakeHold: { by: 'x', reason: 'y' } }, work: { id: 'W-1', phase: 'done' } }).category, 'history');
});

test("verify lets an unverified question reach Alex, or drops it with a note", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const { reachesAlex } = await import('../core/derive.mjs');
  const s = openStore();
  const { id } = s.append(build, ctx());
  for (const [q, v] of [['TB-1', 'unverified'], ['TB-2', 'unverified']]) s.append({ kind: 'import', target: `questions/${q}`, payload: { title: 'Which?', status: 'open', work: id, verification: v } }, ctx('import'));
  s.appendAll(commandsFor('verify', { id: 'TB-1', keep: true, note: 'real product question' }), ctx({ by: 'board lead' }));
  s.appendAll(commandsFor('verify', { id: 'TB-2', keep: false, note: 'duplicate of TB-9' }), ctx({ by: 'board lead' }));
  assert.equal(reachesAlex(s.state.questions['TB-1']), true);
  assert.deepEqual([s.state.questions['TB-2'].status, s.state.questions['TB-2'].verificationNote], ['superseded', 'duplicate of TB-9']);
  assert.throws(() => s.appendAll(commandsFor('verify', { id: 'TB-1', keep: true, note: 'again' }), ctx()), /already verified/);
});

test('answering the last open question moves a record out of clarification to ready, unless it waits on someone', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = openStore();
  const a = s.append(build, ctx()).id, b = s.append(build, ctx()).id;
  for (const [q, w] of [['TB-1', a], ['TB-2', a], ['TB-3', b]]) s.append({ kind: 'import', target: `questions/${q}`, payload: { title: 'Which?', status: 'open', work: w, verification: 'verified', options: [{ key: 'a', text: 'A' }] } }, ctx('import'));
  for (const id of [a, b]) s.appendAll(commandsFor('triage', { work: id, bucket: 'clarify', note: 'asked' }), ctx({ by: 'board lead' }));
  s.append(ev(b, { type: 'wait', who: 'product', what: 'their call', evidence: 'TB-9' }), ctx());
  s.appendAll(commandsFor('answer', { id: 'TB-1', choice: 'a' }), ctx({ by: 'local-head' }));
  assert.equal(s.state.work[a].phase, 'clarification', 'one question still open');
  s.appendAll(commandsFor('answer', { id: 'TB-2', choice: 'a' }), ctx({ by: 'local-head' }));
  s.appendAll(commandsFor('answer', { id: 'TB-3', choice: 'a' }), ctx({ by: 'local-head' }));
  assert.deepEqual([s.state.work[a].phase, s.state.work[b].phase], ['ready', 'clarification']);
});

test('renaming a seat moves every exact use of its label (stream, owner, assignment owner, question asker) and nothing else', () => {
  const old = 'sup: stream-conf-stack', next = 'sup: stream-2';
  const s = openStore(':memory:', { supervisors: [old] });
  const { id } = s.append(build, ctx());
  s.append(ev(id, { type: 'assign', assignmentId: 'R1', kind: 'implementation', status: 'started', owner: old, evidence: 'brief' }), ctx());
  s.append({ kind: 'import', target: 'questions/TB-1', payload: { title: 'Which?', status: 'open', work: id, from: old } }, ctx());
  s.append({ kind: 'rename_seat', payload: { from: old, to: next } }, ctx());
  const w = s.state.work[id];
  assert.equal(w.stream, next);
  assert.equal(w.owner, next);
  assert.equal(w.assignments[0].owner, next);
  assert.equal(s.state.questions['TB-1'].from, next);
  assert.ok(!JSON.stringify(s.state).includes(`"${old}"`), 'no exact old label is left anywhere');
  assert.deepEqual(s.replay(), s.state);
});

test('a seat parks a record with no assignment by naming what it waits on, and the idle nudge stops counting it', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const { planIdleOwners } = await import('../core/notifier.mjs');
  const s = openStore();
  const id = s.append({ kind: 'create', payload: { title: 'Board bug', kind: 'factory', owner: 'dev' } }, ctx()).id;
  s.append({ kind: 'update', target: id, payload: { owner: 'dev', stream: 'dev' } }, ctx());
  s.appendAll(commandsFor('progress', { work: id, waitingOn: 'Alex: role file edit', actor: 'alex', text: 'needs a tools line' }), ctx({ by: 'dev' }));
  assert.equal(s.state.work[id].waitingOn.who, 'Alex: role file edit');
  assert.deepEqual(planIdleOwners({ seats: [{ label: 'dev', status: 'idle' }], works: s.state.work, watch: { dev: { since: 0 } }, now: 1e9 }).due, []);
  s.appendAll(commandsFor('progress', { work: id, waitingOn: 'clear', text: 'Alex made the edit' }), ctx({ by: 'dev' }));
  assert.equal(s.state.work[id].waitingOn, null);
});

test('cancel closes a stuck assignment with evidence, keeping its history', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = openStore();
  const { id } = s.append(build, ctx());
  s.append(ev(id, { type: 'assign', assignmentId: 'R1', kind: 'implementation', status: 'started', owner: 'trusted-review-1', evidence: 'brief' }), ctx());
  s.appendAll(commandsFor('cancel', { work: id, assignmentId: 'R1', expectedVersion: 1, evidence: 'its pane is gone' }), ctx({ by: 'triage board worker' }));
  const a = s.state.work[id].assignments[0];
  assert.deepEqual([a.status, a.history.at(-1).status], ['cancelled', 'started']);
  assert.throws(() => commandsFor('cancel', { work: id, assignmentId: 'R1' }), /evidence/);
});

test('the board developer settles a finding by hand with a note (resolved or accepted)', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const [c] = commandsFor('settle_finding', { work: 'W-1', findingId: 'F2', status: 'resolved', note: 'fixed in 97dcf04' });
  assert.deepEqual(c.payload, { type: 'finding', findingId: 'F2', status: 'resolved', note: 'fixed in 97dcf04' });
  assert.throws(() => commandsFor('settle_finding', { work: 'W-1', findingId: 'F2', status: 'open', note: 'x' }), /resolved or accepted/);
});

test('a scout is created ready, its dispatch reaches its stream, it proposes build work linked back, and closes with no change', async () => {
  const { boardView } = await import('../views/board.mjs');
  const { scoutPlan } = await import('../core/scout.mjs');
  const { commandsFor } = await import('../core/actions.mjs');
  const { eligibleRequests } = await import('../core/notifier.mjs');
  const S = 'sup: stream-1', s = openStore(':memory:', { supervisors: [S] });
  const act = (action, args) => s.appendAll(commandsFor(action, args), ctx({ by: S, now: '2026-12-15T20:00:00.000Z' }));
  const cfg = { supervisors: { [S]: {} }, scout: { projects: ['app'], maxProposals: 3, maxUntriaged: 5 } };
  const first = scoutPlan([], [], cfg, ctx().now).create;
  const { id } = s.append({ kind: 'create', payload: first }, ctx());
  assert.deepEqual([s.state.work[id].phase, s.state.work[id].stream], ['ready', S]);
  s.append(ev(id, { type: 'transition', to: 'queued' }), ctx());
  s.append(ev(id, { type: 'request', request: 'dispatch' }), ctx());
  assert.deepEqual(eligibleRequests(s.state.work, null, [S]).map(e => [e.key, e.to]), [[`${id}/R1`, S]]);
  act('ack', { ref: `${id}/R1`, outcome: 'received', by: S });
  act('assign', { work: id, assignmentId: 'A1', kind: 'discovery', status: 'queued', owner: 'sbx: stream-1', evidence: 'scout brief' });
  assert.equal(s.state.work[id].phase, 'queued');
  act('progress', { work: id, assignmentId: 'A1', expectedVersion: 1, stage: 'started' });
  assert.equal(s.state.work[id].phase, 'implementation');
  assert.equal(s.state.work[id].implementer, null);
  act('progress', { work: id, assignmentId: 'A1', expectedVersion: 2, stage: 'working', text: 'Checking the result set' });
  const card = boardView(s.state, { supervisors: [S] }).find(c => c.id === id);
  assert.deepEqual([card.phaseLabel, card.category, card.running?.id], ['Discovery in progress', 'progress', 'A1']);
  act('progress', { work: id, discovery: 'NoMethodError in people_controller.rb:88', text: 'Sentry link, reproduced' });
  const proposed = Object.values(s.state.work).find(x => x.proposedFrom === id);
  assert.deepEqual([proposed.kind, proposed.phase], ['build', 'proposed']);
  act('done', { work: id, assignmentId: 'A1', expectedVersion: 3, noChange: { verifiedOn: 'abc1234', evidence: 'Coverage: complete\n1 filed, 2 skipped' } });
  assert.equal(s.state.work[id].phase, 'done');
  const replay = s.replay();
  assert.deepEqual(replay.work[id].source.scan, first.source.scan);
  assert.equal(scoutPlan(Object.values(replay.work), [], cfg, ctx().now).create.source.scan.pass, 'other');
});

test("an answered question releases a record wait that names it (W-375: W-316 still showed TB-210)", async () => {
  const s = openStore(':memory:'), c = { now: '2026-11-10T23:00:00.000Z', by: 'test' };
  const id = s.append({ kind: 'create', payload: { title: 'Lock state' } }, c).id;
  s.append({ kind: 'ask', payload: { title: 'Lock state?', work: id, options: [{ key: 'a', text: 'a' }] } }, c);
  const q = Object.keys(s.state.questions)[0];
  s.append({ kind: 'event', target: id, payload: { type: 'wait', who: q, what: 'parked on it', evidence: 'x' } }, c);
  s.append({ kind: 'answer', target: q, payload: { choice: 'a' } }, c);
  assert.equal(s.state.work[id].waitingOn, null);
});

test("a record parked on another W-n is released when that record is resolved (W-891, W-892 still waited on W-879 after it was done)", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = openStore(':memory:'), c = { now: '2026-12-08T23:40:00.000Z', by: 'factory-developer' };
  const a = s.append({ kind: 'create', payload: { title: 'Context rollover', kind: 'factory' } }, c).id;
  const b = s.append({ kind: 'create', payload: { title: 'Agent interchangeable', kind: 'factory' } }, c).id;
  const other = s.append({ kind: 'create', payload: { title: 'Unrelated' } }, c).id;
  s.append({ kind: 'event', target: b, payload: { type: 'wait', who: a, what: 'queued behind it', evidence: 'x' } }, c);
  s.append({ kind: 'event', target: other, payload: { type: 'wait', who: 'Alex', what: 'his call', evidence: 'x' } }, c);
  s.appendAll(commandsFor('resolve', { work: a, note: 'done in abc123' }), c);
  assert.equal(s.state.work[a].phase, 'done');
  assert.equal(s.state.work[b].waitingOn, null);
  assert.match(s.state.work[b].updates.at(-1).text, new RegExp(`No longer waiting on ${a}: it is done`));
  assert.equal(s.state.work[other].waitingOn.who, 'Alex', 'a wait on anything else stays');
});

test('a shared PR passing internal review on one record settles that review round on its same-work partner (W-438: W-44 stuck in fixes after W-74 passed on #8301)', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = openStore();
  const pr = 'https://github.com/acme-org/app/pull/8301';
  const at = now => ctx({ now, by: 'sup: stream-1' });
  const T = '2026-11-12T03:00:00.000Z';
  const a = s.append({ kind: 'create', payload: { title: 'Seat lock', kind: 'build', links: { pr } } }, at(T)).id;
  const b = 'W-9'; s.append({ kind: 'import', target: 'work/W-9', payload: { id: 'W-9', title: 'Termination step', phase: 'intake', kind: 'build', links: { pr }, assignments: [], requests: [], updates: [], aliases: [], reviews: [], findings: [], checks: [], criteria: [], related: [] } }, at(T));
  s.appendAll(commandsFor('relate', { work: b, to: a, note: 'one PR' }), at(T));
  for (const id of [a, b]) {
    for (const to of ['ready', 'queued', 'implementation']) s.append(ev(id, { type: 'transition', to, owner: 'sup: stream-1' }), at(T));
    s.append(ev(id, { type: 'implementation_done', head: 'aaa1111' }), at(T));
    s.append(ev(id, { type: 'review', head: 'aaa1111', by: 'sbx: stream-1 internal-review', result: 'findings', findings: [{ text: `${id}: race` }] }), at(T));
  }
  assert.deepEqual([s.state.work[a].phase, s.state.work[b].phase], ['fixes', 'fixes']);
  s.append(ev(a, { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed in bbb2222' }), at(T));
  assert.equal(s.state.work[a].phase, 'ready_for_human');
  assert.deepEqual(s.state.work[b].findings.map(f => f.status), ['resolved']);
  assert.match(s.state.work[b].findings[0].note, new RegExp(`${a}`));
  assert.equal(s.state.work[b].phase, 'ready_for_human');
});

test("a find the record's own rule covers is filed in scope: an open finding on that record for its PR, not a new record (W-450: W-449 split out of W-221)", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = openStore();
  const { id } = s.append(build, ctx());
  const before = Object.keys(s.state.work).length;
  s.appendAll(commandsFor('progress', { work: id, discovery: 'ADP backfill workerID shows Person#employee_id', text: 'source_meta.backfill_worker_positions[].workerID: same rule, same method', inScope: true }), ctx({ by: 'sbx: stream-1' }));
  assert.equal(Object.keys(s.state.work).length, before, 'no new record');
  assert.deepEqual(s.state.work[id].findings.map(f => [f.status, f.text]), [['open', 'ADP backfill workerID shows Person#employee_id: source_meta.backfill_worker_positions[].workerID: same rule, same method']]);
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../mcp/server.mjs', import.meta.url), 'utf8'), /inScope/);
});

test("a clean internal review counts for every live record on the same PR at that head (W-628: W-45, W-46, W-143 and W-144 each asked for one of #8245)", () => {
  const s = openStore();
  const pr = 'https://github.com/acme-org/app/pull/8245';
  const at = ctx({ now: '2026-11-21T00:00:00.000Z', by: 'sup: stream-1' });
  const ids = ['W-45', 'W-46', 'W-9'].map(id => { s.append({ kind: 'import', target: `work/${id}`, payload: { id, title: id, phase: 'intake', kind: 'build', links: { pr: id === 'W-9' ? 'https://github.com/acme-org/app/pull/1' : pr }, assignments: [], requests: [], updates: [], aliases: [], reviews: [], findings: [], checks: [], criteria: [], related: [] } }, at); return id; });
  for (const id of ids) {
    for (const to of ['ready', 'queued', 'implementation']) s.append(ev(id, { type: 'transition', to, owner: 'sup: stream-1' }), at);
    s.append(ev(id, { type: 'implementation_done', head: 'ad3a547' }), at);
  }
  s.append(ev('W-45', { type: 'review', head: 'ad3a547', by: 'sbx: stream-1 internal-review', result: 'clean' }), at);
  assert.equal(s.state.work['W-46'].reviews.length, 1, 'the partner on the same PR has the review');
  assert.match(s.state.work['W-46'].reviews[0].by, /W-45/);
  assert.equal(s.state.work['W-46'].phase, s.state.work['W-45'].phase);
  assert.equal(s.state.work['W-9'].reviews.length, 0, 'another PR is untouched');
});

test("a record on a shared PR isn't reviewed while another record's fixes round runs or its review findings are open on that PR (W-646: W-144 went to awaiting approval during W-77 R30)", async () => {
  const { derivedCtx } = await import('../core/store.mjs');
  const { gate } = await import('../core/work.mjs');
  const s = openStore();
  const pr = 'https://github.com/acme-org/app/pull/8245';
  const at = ctx({ now: '2026-11-21T05:00:00.000Z', by: 'sup: stream-1' });
  for (const id of ['W-77', 'W-144']) {
    s.append({ kind: 'import', target: `work/${id}`, payload: { id, title: id, phase: 'intake', kind: 'build', links: { pr }, assignments: [], requests: [], updates: [], aliases: [], reviews: [], findings: [], checks: [], criteria: [], related: [] } }, at);
    for (const to of ['ready', 'queued', 'implementation']) s.append(ev(id, { type: 'transition', to, owner: 'sup: stream-1' }), at);
    s.append(ev(id, { type: 'implementation_done', head: 'e803438' }), at);
  }
  s.append(ev('W-144', { type: 'review', head: 'e803438', by: 'old review', result: 'clean' }), at);
  s.append(ev('W-77', { type: 'review', head: 'e803438', by: 'R28', result: 'findings', findings: [{ text: 'A1 non-reader sees the cascaded end date' }] }), at);
  const held = () => gate(s.state.work['W-144'], { now: at.now, ...derivedCtx(s.state, 'W-144') });
  assert.match(held().reasons.join(' '), /W-77 has 1 open review finding\(s\) on this PR/);
  s.append(ev('W-77', { type: 'assign', assignmentId: 'A9', kind: 'fixes', owner: 'sbx: stream-1', status: 'started', evidence: 'R30' }), at);
  assert.match(held().reasons.join(' '), /W-77's fixes round \(A9\) is changing this PR/);
  s.append(ev('W-77', { type: 'finding', findingId: 'F1', status: 'resolved', note: 'fixed' }), at);
  s.append(ev('W-77', { type: 'assignment_done', assignmentId: 'A9', expectedVersion: 1, head: 'e803438' }), at);
  assert.equal(held().reasons.some(r => /W-77/.test(r)), false, 'clear once the sibling is settled');
});

test("a ready record drops back when a same-PR sibling's fixes round starts, and a record on another PR stays ready (W-1289)", () => {
  const s = openStore();
  const pr = 'https://github.com/acme-org/app/pull/8245';
  const at = ctx({ now: '2026-11-21T05:00:00.000Z', by: 'sup: stream-1' });
  for (const id of ['W-77', 'W-144', 'W-9']) {
    s.append({ kind: 'import', target: `work/${id}`, payload: { id, title: id, phase: 'intake', kind: 'build', links: { pr: id === 'W-9' ? 'https://github.com/acme-org/app/pull/1' : pr }, assignments: [], requests: [], updates: [], aliases: [], reviews: [], findings: [], checks: [], criteria: [], related: [] } }, at);
    for (const to of ['ready', 'queued', 'implementation']) s.append(ev(id, { type: 'transition', to, owner: 'sup: stream-1' }), at);
    s.append(ev(id, { type: 'implementation_done', head: 'e803438' }), at);
  }
  for (const id of ['W-144', 'W-9']) s.append(ev(id, { type: 'review', head: 'e803438', by: 'R1', result: 'clean' }), at);
  for (const id of ['W-144', 'W-9']) s.state.work[id].phase = 'ready_for_human';
  s.append(ev('W-77', { type: 'assign', assignmentId: 'A9', kind: 'fixes', owner: 'sbx: stream-1', status: 'started', evidence: 'R30' }), at);
  assert.equal(s.state.work['W-144'].phase, 'rereview');
  assert.match(s.state.work['W-144'].updates.at(-1).text, /W-77's fixes round \(A9\) is changing this PR/);
  assert.equal(s.state.work['W-9'].phase, 'ready_for_human');
});

test('W-840: the replay check names the first logged event this code refuses, and writes nothing', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'sf-store-')), 'factory.db');
  const s = openStore(path);
  const { id } = s.append(build, ctx());
  s.close();
  assert.deepEqual(replayCheck(path), { ok: true, events: 1 });
  // Logged under older code; this fold refuses it (the 12-05 boot crash: "No request R11").
  const db = new DatabaseSync(path);
  db.prepare('INSERT INTO events (at, by, kind, target, payload, ctx) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ctx().now, 'test', 'event', id, JSON.stringify({ type: 'ack', requestId: 'R11', outcome: 'done' }), JSON.stringify(ctx()));
  db.close();
  const size = statSync(path).size;
  const r = replayCheck(path);
  assert.deepEqual([r.ok, r.seq, r.target], [false, 2, id]);
  assert.match(r.error, /No request R11/);
  assert.equal(statSync(path).size, size);
});

test('W-884: the replay reads the log and lets go of it before folding, so the live server keeps writing meanwhile', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'sf-store-')), 'factory.db');
  const s = openStore(path);
  s.append(build, ctx()); s.append(build, ctx());
  s.close();
  const writer = new DatabaseSync(path);
  writer.exec('PRAGMA busy_timeout = 0');
  const write = () => writer.prepare('INSERT INTO events (at, by, kind, target, payload, ctx) VALUES (?, ?, ?, ?, ?, ?)').run(ctx().now, 'test', 'create', null, JSON.stringify(build.payload), JSON.stringify(ctx()));
  // The failure mode: a reader still walking the log holds its lock, and the writer gets "database is locked".
  const held = new DatabaseSync(path, { readOnly: true }), it = held.prepare('SELECT * FROM events').iterate();
  it.next();
  assert.throws(write, /locked/);
  held.close();
  for (const row of readEvents(path)) { assert.ok(row.seq); write(); }
  writer.close();
});
