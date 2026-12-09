import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../core/work.mjs';
const head='572fa725876a738f6bd76637151b51f5ee3fa246', url='https://github.com/acme-org/app/pull/8363';
const ctx={now:'2026-10-27T23:40:00Z',by:'fixture',openQuestions:0,verifiedPrs:[{url,head,state:'OPEN',isDraft:false}],prHead:head,prState:{url,head,state:'OPEN',isDraft:false}};
const ev=(w,e,c=ctx)=>W.applyEvent(w,e,c).work;
function ready(){let w=W.createWork({id:'W-1',title:'PR fixture',links:{pr:url}},ctx);w=ev(w,{type:'head',sha:head});return ev(w,{type:'await_approval',head,prs:[{url}],evidence:'fixture',waiver:{by:'Alex',reason:'Explicit fixture waiver',authorization:'fixture only'}});}
const assign=w=>ev(w,{type:'assign',assignmentId:'R6',kind:'fixes',status:'started',owner:'worker',evidence:'No-change probe brief'});
const done={type:'assignment_done',assignmentId:'R6',expectedVersion:1,noChange:{verifiedOn:head,evidence:'Reloaded records; all display/filter sets identical'}};
test('an explicit no-change PR probe finishes only its assignment, restores existing human approval wait and creates no review request',()=>{
 const before=ready(), running=assign(before), x=ev(running,done);
 assert.equal(x.assignments.at(-1).status,'done');assert.equal(x.assignments.at(-1).noChange.verifiedOn,head);
 assert.deepEqual(x.requests,before.requests);assert.equal(x.phase,'awaiting_human_approval');assert.deepEqual(x.approvalWait,before.approvalWait);
 for(const k of ['internalReviewWaivers','reviews','criteria','checks','findings','completion'])assert.deepEqual(x[k],before[k],k);
});
test('a no-change probe on an unreviewed PR preserves its pending human/internal work without adding a request or waiver',()=>{
 let w=ready();w.phase='rereview';w.approvalWait=null;w.internalReviewWaivers=[];w.requests=[{id:'R1',type:'review',head,at:'2026-10-27T23:00:00Z',ack:null}];
 const x=ev(assign(w),done);assert.equal(x.phase,'rereview');assert.deepEqual(x.requests,w.requests);assert.deepEqual(x.reviews,[]);assert.deepEqual(x.internalReviewWaivers,[]);assert.notEqual(x.phase,'done');
});
test('no-change requires explicit evidence, a recorded unchanged baseline and a fresh matching PR read; changed code is rejected atomically',()=>{
 const w=assign(ready());
 for(const [e,c] of [[{...done,noChange:{verifiedOn:head}},ctx],[done,{...ctx,prState:null,prHead:null}],[done,{...ctx,prState:{...ctx.prState,head:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'},prHead:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'}]])assert.throws(()=>ev(w,e,c),/evidence|GitHub|head|commit|unchanged/i);
 const changed=W.observeHead(w,{sha:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',via:'github'},ctx);
 assert.throws(()=>ev(changed,{...done,noChange:{...done.noChange,verifiedOn:changed.head}},{...ctx,prHead:changed.head,prState:{...ctx.prState,head:changed.head}}),/baseline|started|unchanged/i);
 assert.equal(w.assignments.at(-1).status,'started');
});
test('ordinary done with no explicit no-change outcome still requests review even at the same commit',()=>{
 const x=ev(assign(ready()),{type:'assignment_done',assignmentId:'R6',expectedVersion:1,head});
 assert.equal(x.phase,'rereview');assert.equal(x.requests.at(-1).type,'review');assert.equal(x.requests.at(-1).assignment,'R6');
});
test('current request projection ignores previous heads and assignments but retains their history',()=>{
 const w=ready();w.phase='rereview';w.requests=[{id:'R1',type:'review',head:'557021cfb53',at:'2026-10-27T21:00:00Z',ack:{outcome:'done'}}];
 assert.equal(W.phaseRequest(w),null);
 w.requests.push({id:'R2',type:'review',head,assignment:'old',at:'2026-10-27T23:40:00Z',ack:{outcome:'done'}});
 w.assignments=[{id:'new',kind:'fixes',status:'done',at:'2026-10-27T23:30:00Z'}];assert.equal(W.phaseRequest(w),null);
 w.requests.push({id:'R3',type:'review',head,assignment:'new',at:'2026-10-27T23:40:00Z',ack:null});assert.equal(W.phaseRequest(w).id,'R3');assert.equal(w.requests.length,3);
 w.requests=[{id:'R0',type:'review',head,at:'2026-10-27T22:00:00Z',ack:{outcome:'done'}}];assert.equal(W.phaseRequest(w),null,'legacy same-head request predates the newer assignment');
});

test('an uncorrelated legacy request at the same timestamp as a newer assignment is not current',()=>{
 const w=ready();w.phase='rereview';w.assignments=[{id:'new',kind:'fixes',status:'done',at:ctx.now}];w.requests=[{id:'old',type:'review',head,at:ctx.now,ack:{outcome:'done'}}];assert.equal(W.phaseRequest(w),null);
 w.requests.push({id:'new',type:'review',head,assignment:'new',at:ctx.now,ack:null});assert.equal(W.phaseRequest(w).id,'new');
});

test('an explicit no-change legacy completion cannot silently become a code review request',()=>{
 const w=ready();w.phase='implementation';assert.throws(()=>ev(w,{type:'implementation_done',head,noChange:{verifiedOn:head,evidence:'Explicit no-code outcome'}}),/no-change.*assignment|assignment.*no-change/i);
});
test('a no-change fixes round on red CI accepts the CI finding with its verdict and puts a ready PR back in approval wait',()=>{
 const red=W.observeHealth(ready(),{head,conflict:false,failing:['ci/circleci: test']},ctx);
 assert.equal(red.phase,'fixes');
 const x=ev(assign(red),{...done,noChange:{verifiedOn:head,evidence:'flake: import_spec:118; red on main: participant_spec:454'}},{...ctx,now:'2026-11-05T00:00:00Z'});
 assert.deepEqual(x.findings.map(f=>[f.status,f.note]),[['accepted','No change (R6): flake: import_spec:118; red on main: participant_spec:454']]);
 assert.deepEqual([x.phase,x.approvalWait?.head],['awaiting_human_approval',head]);
});

test('W-80 shape: a CI finding from an old head closes when the head moves, and a round left in fixes always has a request (W-208)', () => {
 const later = { ...ctx, now: '2026-11-06T00:00:00Z' };
 const B = 'b'.repeat(40), atB = { ...later, prHead: B, prState: { ...ctx.prState, head: B }, verifiedPrs: [{ url, head: B, state: 'OPEN', isDraft: false }] };
 let w = W.observeHealth(ready(), { head, conflict: false, failing: ['ci/circleci: test'] }, later);
 w = W.observeHead(w, { sha: B, via: 'github' }, atB);
 assert.deepEqual(w.findings.map(f => f.status), ['resolved'], 'the old head\'s CI finding is superseded');
 w = W.observeHealth(w, { head: B, conflict: false, failing: ['ci/circleci: test'] }, atB);
 w.findings.push({ id: 'F9', text: 'a reviewer finding still open', status: 'open', severity: null, reviewHead: B, note: null });
 w = ev(w, { type: 'assign', assignmentId: 'R6', kind: 'fixes', status: 'started', owner: 'worker', evidence: 'No-change probe brief' }, atB);
 const x = ev(w, { type: 'assignment_done', assignmentId: 'R6', expectedVersion: 1, noChange: { verifiedOn: B, evidence: 'red on main: participant_spec:454' } }, atB);
 assert.equal(x.phase, 'fixes');
 assert.ok(x.requests.some(r => r.type === 'fixes' && !r.ack && r.head === B), 'fixes with nothing pending would strand the record');
});

test('a CI finding accepted as "red on main" asks for a merge of main once main is green again, once per PR head (W-208 part 3, W-983)', () => {
 const later = { ...ctx, now: '2026-11-06T00:00:00Z' };
 const red = W.observeHealth(ready(), { head, conflict: false, failing: ['ci/circleci: test'] }, later);
 const x = ev(ev(red, { type: 'assign', assignmentId: 'R6', kind: 'fixes', status: 'started', owner: 'worker', evidence: 'probe' }, later),
   { type: 'assignment_done', assignmentId: 'R6', expectedVersion: 1, noChange: { verifiedOn: head, evidence: 'red on main: participant_spec:454' } }, later);
 assert.equal(x.phase, 'awaiting_human_approval');
 const still = { head, conflict: false, failing: ['ci/circleci: test'] };
 assert.equal(W.observeHealth(x, { ...still, mainGreen: null }, later), x, 'main still red: nothing to merge yet');
 const m = W.observeHealth(x, { ...still, mainGreen: 'main0001' }, later);
 assert.equal(m.phase, 'fixes');
 assert.deepEqual([m.findings.at(-1).source.type, m.requests.at(-1).type], ['merge_main', 'fixes']);
 assert.equal(W.observeHealth(m, { ...still, mainGreen: 'main0001' }, later), m, 'once per green main commit');
 const now = { ...ctx, now: '2026-12-10T00:00:00Z' }, m2 = W.observeHealth(x, { ...still, mainGreen: 'main0001' }, now);
 assert.equal(W.observeHealth(m2, { ...still, mainGreen: 'main0002' }, now), m2, 'once per PR head, even when main moves on');
 assert.equal(W.observeHealth(x, { ...still, failing: [], mainGreen: 'main0001' }, later), x, 'green at the head: nothing to do');
});

test('a stranded PR record (nothing live, nothing pending) is healed: fixes when findings are open, else back to approval wait on a clean review (W-149, W-160, W-138)', () => {
 const later = { ...ctx, now: '2026-11-06T00:00:00Z' };
 // W-160 shape: fixes, open review findings, no assignment, no request.
 let w = ready(); w.phase = 'fixes'; w.approvalWait = null;
 w.findings.push({ id: 'F2', text: 'x', status: 'open', severity: null, reviewHead: head, note: null });
 assert.ok(W.stranded(w));
 let h = ev(w, { type: 'heal', isDraft: false }, later);
 assert.equal(h.requests.at(-1).type, 'fixes'); assert.ok(!W.stranded(h));
 // W-149 shape: a CI finding from an old head is closed by the heal.
 w = ready(); w.phase = 'fixes'; w.approvalWait = null;
 w.findings.push({ id: 'F2', text: 'ci', status: 'open', severity: null, reviewHead: null, note: null, source: { type: 'ci', head: 'old0000' } });
 h = ev(w, { type: 'heal', isDraft: false }, later);
 assert.equal(h.findings[0].status, 'resolved');
 // W-138 shape: rereview with a clean review at the head and a ready PR goes back to approval wait, with no new review.
 w = ready(); w.phase = 'rereview'; w.approvalWait = null; w.reviews.push({ head, by: 'sbx: s internal-review', result: 'clean', at: ctx.now });
 h = ev(w, { type: 'heal', isDraft: false }, later);
 assert.equal(h.phase, 'awaiting_human_approval');
 assert.ok(!W.stranded(ready()), 'approval wait is not stranded');
});

test('a no-change fixes round also settles review-thread feedback at the head, with its evidence (W-149)', () => {
 const later = { ...ctx, now: '2026-11-06T00:00:00Z' };
 const fb = W.observeHealth(ready(), { head, conflict: false, failing: [], threads: [{ id: 'T1', by: 'bot', url: 'u' }] }, later);
 assert.equal(fb.phase, 'fixes');
 const x = ev(ev(fb, { type: 'assign', assignmentId: 'R6', kind: 'fixes', status: 'started', owner: 'worker', evidence: 'probe' }, later),
   { type: 'assignment_done', assignmentId: 'R6', expectedVersion: 1, noChange: { verifiedOn: head, evidence: 'replied on T1: the claim is wrong, see the spec' } }, later);
 assert.deepEqual([x.findings.at(-1).status, x.phase], ['accepted', 'awaiting_human_approval']);
});

test('a fixes request acked received (queued behind other work) is pending, so the heal leaves it alone (W-216)', () => {
 const later = { ...ctx, now: '2026-11-06T02:00:00Z' };
 let w = ready(); w.phase = 'fixes'; w.approvalWait = null;
 w.findings.push({ id: 'F2', text: 'thread', status: 'open', severity: null, reviewHead: head, note: null });
 w = ev(w, { type: 'heal', isDraft: false }, later);
 const r = w.requests.at(-1); r.ack = { by: 's', outcome: 'received', note: 'queued behind W-193', at: later.now };
 assert.ok(!W.stranded(w, later.now));
 r.ack.outcome = 'declined';
 assert.ok(W.stranded(w, later.now), 'a declined request leaves it stranded');
});

test('a new comment (PR conversation or Teamwork task) reopens approval-wait work once, as comment feedback, not a review thread', () => {
 const later = { ...ctx, now: '2026-11-06T05:00:00Z' };
 const fb = W.observeHealth(ready(), { head, conflict: false, failing: [], comments: [{ id: 'tw-comment-3', by: 'teamwork user 7', url: 'u' }] }, later);
 assert.deepEqual([fb.phase, fb.findings.at(-1).source.type], ['fixes', 'comments']);
 assert.doesNotMatch(fb.findings.at(-1).text, /review thread/);
 assert.equal(W.observeHealth(fb, { head, conflict: false, failing: [], comments: [{ id: 'tw-comment-3', by: 'x', url: 'u' }] }, later), fb, 'told once');
});

test("a comments finding quotes each comment's text, and an open one holding only ids gets the text on the next read (W-445: W-439 and W-440 parked when teamwork-mini was down)", () => {
 const later = { ...ctx, now: '2026-11-12T05:00:00Z' };
 const old = W.observeHealth(ready(), { head, conflict: false, failing: [], comments: [{ id: 'tw-comment-3', by: 'teamwork user 7', url: 'u' }] }, later);
 assert.doesNotMatch(old.findings.at(-1).text, /Still active/);
 const quoted = W.observeHealth(old, { head, conflict: false, failing: [], comments: [{ id: 'tw-comment-3', by: 'teamwork user 7', url: 'u', text: 'Still active today' }] }, later);
 assert.match(quoted.findings.at(-1).text, /teamwork user 7 u: "Still active today"/);
 assert.equal(quoted.findings.length, old.findings.length, 'the same finding, not a second one');
 assert.equal(W.observeHealth(quoted, { head, conflict: false, failing: [], comments: [{ id: 'tw-comment-3', by: 'teamwork user 7', url: 'u', text: 'Still active today' }] }, later), quoted, 'quoted once');
 const fresh = W.observeHealth(ready(), { head, conflict: false, failing: [], comments: [{ id: 'tw-comment-4', by: 'teamwork user 7', url: 'u', text: 'Hide it' }] }, later);
 assert.match(fresh.findings.at(-1).text, /"Hide it"/);
});

test('feedback raised while the latest internal review was clean is an escape, credited to that review (W-154, W-193)', () => {
 const at = now => ({ ...ctx, now });
 let w = ready(); w.reviews = [{ head: 'old0000', result: 'clean', by: 'sbx: s internal-review', at: '2026-11-06T01:00:00Z' }];
 assert.deepEqual(W.escapes(w), []);
 w = W.observeHealth(w, { head, conflict: false, failing: [], threads: [{ id: 'T1', by: 'codex', url: 'u1' }] }, at('2026-11-06T02:00:00Z'));
 assert.deepEqual(W.escapes(w).map(e => [e.finding, e.type, e.review, e.reviewHead]), [[w.findings.at(-1).id, 'threads', 'sbx: s internal-review', 'old0000']]);
 w.reviews.push({ head, result: 'findings', by: 'sbx: s internal-review', at: '2026-11-06T03:00:00Z' });
 w.phase = 'awaiting_human_approval';
 w = W.observeHealth(w, { head, conflict: false, failing: [], comments: [{ id: 'C1', by: 'sam', url: 'u2' }] }, at('2026-11-06T04:00:00Z'));
 assert.equal(W.escapes(w).length, 1, 'feedback after a review that found things is not an escape');
});
test('a verify on a record whose PR already merged closes no-change against main, only when GitHub confirms the merge (W-251: W-32 R7)',()=>{
 let w=W.createWork({id:'W-1',title:'verify',links:{pr:url}},ctx);w=ev(w,{type:'head',sha:head});
 w=ev(w,{type:'assign',assignmentId:'R7',kind:'implementation',status:'started',owner:'worker',evidence:'verify the AC on main'});
 const main='18c66be1'+'0'.repeat(32), verify={type:'assignment_done',assignmentId:'R7',expectedVersion:w.assignments.at(-1).version,noChange:{verifiedOn:main,evidence:'AC met on main'}};
 assert.throws(()=>ev(w,verify),/baseline|GitHub/,'an open PR still follows its review lifecycle');
 const x=ev(w,verify,{...ctx,prState:{url,head,state:'MERGED',isDraft:false}});
 assert.deepEqual([x.phase,x.completion.kind,x.completion.verifiedOn],['done','no-change',main]);
});
test('heal returns a ready PR with a waiver at its head and nothing open to approval wait, not to a review (W-86/W-192 at 21:14Z)',()=>{
 let w=ready();w.phase='fixes';w.approvalWait=null;w.requests=[...w.requests,{id:'R9',type:'fixes',head,at:'2026-11-06T21:00:00Z',ack:{by:'sup',outcome:'declined',at:'2026-11-06T21:01:00Z'}}];
 assert.ok(W.stranded(w,'2026-11-06T21:30:00Z'));
 assert.equal(ev(w,{type:'heal',isDraft:false},{...ctx,now:'2026-11-06T21:00:00Z'}).phase,'rereview','replayed as recorded before the rule');
 const x=ev(w,{type:'heal',isDraft:false},{...ctx,now:'2026-11-06T21:30:00Z'});
 assert.equal(x.phase,'awaiting_human_approval');assert.equal(x.requests.length,w.requests.length,'no review request');
 assert.equal(ev(w,{type:'heal',isDraft:true},{...ctx,now:'2026-11-06T21:30:00Z'}).phase,'rereview','a draft PR still gets its review');
});

test('feedback that lands while the fixes job is parked on a question files a new fixes request, so the supervisor hears of it (W-454: W-439 F3/F4 behind TB-228)', () => {
 const at = { ...ctx, now: '2026-11-12T20:40:00Z' };
 let w = W.observeHealth(ready(), { head, conflict: false, failing: [], comments: [{ id: 'C1', by: 'jm', url: 'u1', text: 'Two PRs?' }] }, at);
 w.requests.at(-1).ack = { by: 'sup', outcome: 'received', at: at.now };
 w = ev(w, { type: 'assign', assignmentId: 'R5', kind: 'fixes', status: 'queued', owner: 'worker', evidence: 'answer F1' }, at);
 w = ev(w, { type: 'progress', assignmentId: 'R5', expectedVersion: 1, stage: 'blocked', waitingOn: 'TB-228', text: 'parked' }, at);
 const before = w.requests.length;
 const x = W.observeHealth(w, { head, conflict: false, failing: [], changesRequested: [{ id: 'RV1', by: 'jm', url: 'u2', at: at.now }] }, at);
 assert.equal(x.requests.length, before + 1);
 assert.deepEqual([x.requests.at(-1).type, x.requests.at(-1).ack], ['fixes', null]);
 const running = ev(w, { type: 'progress', assignmentId: 'R5', expectedVersion: 2, stage: 'started', text: 'resumed' }, at);
 assert.equal(W.observeHealth(running, { head, conflict: false, failing: [], threads: [{ id: 'T1', by: 'sam', url: 'u3' }] }, at).requests.length, before, 'a running fixes job picks it up when it reports done');
});

test('a fixes request received mid-round is not pending once that round finishes: feedback left open is stranded (W-555)', () => {
 const later = { ...ctx, now: '2026-11-18T01:00:00Z' };
 let w = ready(); w.phase = 'fixes'; w.approvalWait = null;
 w = ev(w, { type: 'assign', assignmentId: 'R6', kind: 'fixes', status: 'started', owner: 'worker', evidence: 'brief' }, later);
 // GitHub's next round arrives while R6 runs; the supervisor folds it into R6 and acks it received.
 w = W.observeHealth(w, { head, conflict: false, failing: [], threads: [{ id: 'T1', by: 'rev', url: 'u' }] }, { ...later, now: '2026-11-18T02:18:00Z' });
 w.requests.push({ id: 'R7', type: 'fixes', at: '2026-11-18T02:18:00Z', by: 'github', ack: { by: 's', outcome: 'received', at: '2026-11-18T02:20:00Z' }, head });
 assert.ok(!W.stranded(w, '2026-11-18T03:00:00Z'), 'its round is running');
 const a = w.assignments.at(-1); a.history.push({ status: 'started', at: '2026-11-18T16:54:00Z', by: 's' }); a.status = 'done';
 assert.ok(W.stranded(w, '2026-11-18T17:30:00Z'), 'the round it was folded into is done and the feedback is still open');
});

test('a no-change fixes round whose only open finding is held on an open question asks for no new fixes round; once answered, it does (W-657: W-77 F52 on TB-272)', () => {
 const later = { ...ctx, now: '2026-11-22T00:00:00Z', openQuestionIds: ['TB-272'] };
 let w = ev(ready(), { type: 'discovery', inScope: true, text: 'row cost leaks the seeded date' }, later);
 const F = w.findings.at(-1).id;
 assert.throws(() => ev(w, { type: 'finding', findingId: F, status: 'held', waitingOn: 'TB-9', note: 'x' }, later), /open question/);
 w = ev(w, { type: 'finding', findingId: F, status: 'held', waitingOn: 'TB-272', note: 'full-window cost for non-readers, per TB-272' }, later);
 assert.equal(w.findings.at(-1).status, 'open', 'still open: the gate keeps refusing it');
 w.requests.at(-1).ack = { by: 'sup', outcome: 'received', at: later.now };
 const before = w.requests.length;
 const x = ev(assign(w), done, later);
 assert.equal(x.phase, 'fixes');
 assert.equal(x.requests.length, before, 'no fixes request while TB-272 is open');
 const y = ev(assign(w), done, { ...later, openQuestionIds: [] });
 assert.equal(y.requests.at(-1).type, 'fixes', 'answered: the finding asks for its round again');
 assert.ok(y.requests.length > before);
});
