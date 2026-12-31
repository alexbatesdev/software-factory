import { taskOf } from './projects.mjs';
// The factory's decision log: every command is one append-only row, and state is the fold of the rows.
// Observations a reducer reads (now, GitHub reads) are stored on the row, so a replay never consults live data.
import { RESTART_KINDS, foldRestart } from './restart.mjs';
import { signedOff, TWO_GATES, twoGates } from './support.mjs';
import { DatabaseSync } from 'node:sqlite';
import * as W from './work.mjs';
import { parseAcs } from './derive.mjs';
import { inferStream } from './notifier.mjs';
import { sourceIndex, ownerOf, claimPr, refresh, isRecut, sameWorkPartners } from './correlate.mjs';
import { foldQuestion , QUESTION_ID } from './questions.mjs';
import { PR_REF, prRefUrl, prKey } from './units.mjs';
import { foldThread, THREAD_KINDS } from './threads.mjs';
import { foldTaskRequest, TASK_KINDS } from './task-requests.mjs';
import { foldDeliverable, DELIVERABLE_KINDS } from './deliverables.mjs';
import { foldAwsRequest, AWS_KINDS } from './aws-access.mjs';
import { foldArtifact, ARTIFACT_KINDS } from './artifacts.mjs';
import { foldManifest, MANIFEST_KINDS } from './manifest.mjs';

// Reducer inputs that describe the outside world at decision time. Anything derivable from the log is not stored.
const OBSERVED = ['now', 'by', 'prHead', 'prState', 'verifiedPrs', 'standingWaiver'];

export const emptyState = () => ({ work: {}, questions: {}, threads: {}, taskRequests: {}, awsRequests: {}, notifications: {}, messages: {}, legacy: {}, nextWork: 1, nextMessage: 1, nextQuestion: 1, nextThread: 1, nextTaskRequest: 1, nextAwsRequest: 1, seq: 0 });

// What the reducer needs to know about other records, computed from the fold so far.
/** Support work (Alex's support week, 11-09): a support task's record, or one filed from, under or as the same work as one. */
// From here a same-work link counts from either side of the relation (W-813); earlier events replay one-way, as recorded.
const SAME_WORK_BOTH_FROM = '2026-12-04T19:45:00.000Z';
export const SAFETY_STOP = /\bsafety stop\b/i;
// W-885: features Alex flips from the dashboard; the logged flip wins over config.json until flipped again.
export const FEATURE_TOGGLES = ['decisionRouting', 'escalation', 'rerequest', 'ciRerun', TWO_GATES, 'priorityScore', 'routines', 'claudeFailover'];
export const featureOn = (state, cfg, name) => state.toggles?.[name]?.enabled ?? cfg?.[name]?.enabled === true;
export const supportOf = (state, id, now = SAME_WORK_BOTH_FROM) => supportChain(state, id, new Set(), now).some(w => w.support);
/** The record and those it was filed from, under or as the same work as, nearest first, stopping at a record marked not support: the one chain support follows. */
export function supportChain(state, id, seen = new Set(), now = SAME_WORK_BOTH_FROM) {
  const w = state.work[id];
  if (!w || seen.has(id)) return [];
  seen.add(id);
  // W-719: a support mark Alex cleared (triage support: false) also stops what the record would inherit.
  if (w.support === false) return [w];
  const partners = now >= SAME_WORK_BOTH_FROM ? (scan ? scan.partners.get(id) || [] : sameWorkPartners(state.work, id)) : (w.related || []).filter(r => r.kind === 'same-work').map(r => r.to);
  return [w, ...[w.proposedFrom, w.parent, ...partners].flatMap(r => r ? supportChain(state, r, seen, now) : [])];
}
/** W-685: the Teamwork thread a support record's intake covers (its own, or the nearest along its chain), and whether any task exists to read. */
export const supportThreadOf = (state, id) => { const c = supportChain(state, id); return { thread: c.find(w => w.supportThread)?.supportThread || null, hasTask: c.some(w => taskOf(w)) }; };

/** Records the factory leaves alone: the config's exclude list, plus every support record while Alex has support paused. */
export function skippedIds(state, config) {
  const ids = new Set(config.autoDispatch?.exclude || []);
  if (state.supportPause) for (const id of Object.keys(state.work)) if (supportOf(state, id)) ids.add(id);
  return [...ids];
}

/** prState and owner come only from a live GitHub read; the reducer passes neither, so replay never sees PR state. */
const ANSWERED = ['answered', 'settled'];
/** Work that carries out one of Alex's answers was asked for (W-333): an answered question on the record, or one it names with carriesOut. */
export const askedFor = (state, w) => Object.values(state.questions).some(q => q.work === w.id && ANSWERED.includes(q.status)) || (w.carriesOut || []).some(t => ANSWERED.includes(state.questions[t]?.status)) || !!w.alexAsked;
/** The record as the new-PR gate reads it: support and asked-for work skip Alex's go. */
export const prGateView = (state, w) => ({ ...w, support: supportOf(state, w.id), asked: askedFor(state, w) });

export function derivedCtx(state, id, { prState = () => null, owner, now } = {}) {
  const rec = d => state.work[d];
  const w = rec(id), keys = new Set([w?.source?.key, ...(w?.aliases || [])].filter(Boolean));
  const open = Object.entries(state.questions).filter(([, q]) => q.status === 'open' && (q.work === id || keys.has(q.item)));
  return {
    openQuestions: open.length,
    openQuestionIds: open.map(([k]) => k),
    openDeps: (rec(id)?.deps || []).filter(d => !W.SATISFIES_DEPS.includes(rec(d)?.phase)),
    samePr: samePrHolds(state, w),
    // W-677: a support PR goes ready only on Alex's sign-off at its current head.
    supportReady: supportOf(state, id, now) ? ['intake', 'root-cause'].every(cp => signedOff(state, id, cp)) && (twoGates(state) || signedOff(state, id, 'ready', { head: w?.head })) : null,
    twoGates: twoGates(state),
    depPhase: d => rec(d)?.phase,
    depWorkerDone: d => [...(rec(d)?.assignments || [])].reverse().find(a => a.kind !== 'review')?.status === 'done',
    parked: (w?.assignments || []).filter(W.parked).map(a => {
      const merged = PR_REF.test(a.waitingOn) && prState(prRefUrl(w, a.waitingOn, owner)) === 'MERGED';
      // Parked for its stream's disk recycle (the hard stop, W-550): cleared by the recycled notice after the park (W-571).
      const parkedAt = (a.history || []).at(-1)?.at || '';
      const recycle = /recycle/i.test(a.waitingOn) && Object.values(state.messages || {}).some(m => m.to === w.stream && m.about?.recycled && m.at > parkedAt);
      const freshReview = a.kind === 'review' && Object.values(state.messages || {}).some(m => m.to === w.stream && m.at > parkedAt && m.about?.reviewResumes?.includes(`${w.id} ${a.id}`));
      // W-882: a vendor safety stop isn't waited out; the job moves to a stream whose agent can run it (Alex's W-880 grant).
      const safety = SAFETY_STOP.test(a.waitingOn);
      return { assignmentId: a.id, version: a.version, waitingOn: a.waitingOn, owner: a.owner || null, ...(merged && { why: `${a.waitingOn} merged on GitHub` }), ...(recycle && { recycle: true, why: 'its stream was recycled' }),
        ...(safety && { safety: true, why: 'a vendor safety stop, so it moves to a Claude stream' }),
        watched: QUESTION_ID.test(a.waitingOn) || /^W-\d+$/.test(a.waitingOn) || PR_REF.test(a.waitingOn) || /recycle/i.test(a.waitingOn) || safety || a.kind === 'review' || a.waitingActor === 'alex',
        cleared: QUESTION_ID.test(a.waitingOn) ? state.questions[a.waitingOn]?.status !== 'open' : /^W-\d+$/.test(a.waitingOn) ? W.SATISFIES_DEPS.includes(rec(a.waitingOn)?.phase) : merged || recycle || safety || freshReview };
    }),
  };
}

// Only set inside finish's ready loop, where normalize changes neither links nor related, so the index stays true.
let scan = null;
function scanIndex(works) {
  const byPr = new Map(), partners = new Map(), add = (m, k, v) => m.set(k, [...(m.get(k) || []), v]);
  for (const o of Object.values(works)) {
    const k = prKey(o.links?.pr); if (k) add(byPr, k, o.id);
    for (const r of o.related || []) if (r.kind === 'same-work') { add(partners, o.id, r.to); add(partners, r.to, o.id); }
  }
  for (const [k, v] of partners) partners.set(k, [...new Set(v)]);
  return { byPr, partners };
}

// W-646: a PR is reviewed as a whole, so another live record's fixes round or open review findings on it hold this one.
function samePrHolds(state, w) {
  const key = prKey(w?.links?.pr);
  if (!key) return [];
  return (scan ? (scan.byPr.get(key) || []).map(i => state.work[i]) : Object.values(state.work)).filter(o => o.id !== w.id && !W.TERMINAL.includes(o.phase) && prKey(o.links?.pr) === key).flatMap(o => {
    const run = [...(o.assignments || [])].reverse().find(a => W.BUILDING.includes(a.kind) && W.LIVE_ASSIGNMENT.includes(a.status));
    const open = (o.findings || []).filter(f => f.status === 'open' && f.reviewHead);
    return [...(run ? [`${o.id}'s ${run.kind} round (${run.id}) is changing this PR`] : []), ...(open.length ? [`${o.id} has ${open.length} open review finding(s) on this PR`] : [])];
  });
}

// A record opened for a Teamwork task an earlier support record carried (a reopened investigation) is support too (W-405).
const DUP_PR_FROM = '2026-11-11T21:20:00.000Z';
const SUPPORT_REOPEN_FROM = '2026-11-11T16:30:00.000Z';
// One reading of a record's Teamwork task (projects.mjs); a record with none matches no other (W-715: two "tw-undefined" keys did).
const taskKey = w => { const t = taskOf(w); return t ? `tw-${t}` : null; };
function create(state, fields, ctx) {
  const id = `W-${state.nextWork++}`;
  const task = ctx.now >= SUPPORT_REOPEN_FROM && fields.links?.source && taskKey(fields);
  const support = task && Object.values(state.work).some(w => w.support && taskKey(w) === task);
  state.work[id] = W.createWork({ ...fields, id }, ctx);
  if (support) state.work[id].support = true;
  const claim = fields.links?.pr && claimPr(state, id, fields.links.pr);
  if (claim) state.work[claim.absorb] = W.applyEvent(state.work[claim.absorb], { type: 'absorb', into: id }, ctx).work;
  return id;
}

// An imported record is V1's word for it, stored as is: nothing here re-normalizes it.
function importRow(state, target, payload) {
  const [c, key] = target.split('/');
  if (c === 'legacy' && key === 'nextWork') state.nextWork = payload ?? state.nextWork;
  if (c === 'legacy' && key === 'nextQuestion') state.nextQuestion = payload ?? state.nextQuestion;
  if (payload === null) delete state[c][key]; else state[c][key] = payload;
}

// A message is addressed to a seat label and stays open until that seat acks it; a wake only says it exists.
function foldMessage(state, { kind, target, payload, ctx }) {
  if (kind === 'message') {
    if (!payload.to || !payload.text) throw new Error('A message needs to and text.');
    const id = `M-${state.nextMessage++}`;
    // An fyi needs no action, so it is stored acked: never unread, never a wake (11-09).
    const fyi = !!payload.about?.fyi;
    state.messages[id] = { id, to: payload.to, from: ctx.by, work: payload.work || null, about: payload.about || {}, text: payload.text, at: ctx.now, ackedAt: fyi ? ctx.now : null, ackedBy: fyi ? 'fyi' : null };
    return id;
  }
  const m = state.messages[target] || (() => { throw new Error(`There is no message ${target}.`); })();
  // The factory may only expire a message to a seat that is gone (W-578); every real ack is the addressee's.
  if (ctx.by !== m.to && !(ctx.by === 'factory (expired)' && payload.outcome === 'expired')) throw new Error(`${target} is addressed to ${m.to}; only that seat acks it.`);
  if (!m.ackedAt) state.messages[target] = { ...m, ackedAt: ctx.now, ackedBy: ctx.by, outcome: payload.outcome || 'received' };
  return target;
}

// W-474: a main-CI watcher record withdrawn with a note naming the open record that covers it ("Covered by W-463")
// hands its check keys there, as a duplicate close does; otherwise the watcher refiles the check minutes later.
const COVERED_BY_FROM = '2026-11-13T17:15:00.000Z';
function coveredBy(state, id, cur, payload, ctx) {
  if (ctx.now < COVERED_BY_FROM || ![cur.source?.key, ...(cur.aliases || [])].some(k => k?.startsWith('ci:'))) return null;
  return (String(payload.note).match(/\bW-\d+\b/g) || []).find(x => x !== id && state.work[x] && !W.TERMINAL.includes(state.work[x].phase)) || null;
}

/** Streams switched off (W-1026), as dispatch's held map: stream → why it takes no new work. */
export const streamsOff = state => new Map(Object.entries(state.streamsOff || {}).map(([to, o]) => [to, `switched off by ${o.by}${o.why ? `: ${o.why}` : ''}`]));

/** Apply one logged row to state in place. Throws when the reducer refuses it. */
export function fold(state, row, { supervisors = [] } = {}) {
  const { kind, target: id, payload, ctx: observed } = row;
  if (kind === 'import') { importRow(state, id, payload); state.seq = row.seq; return id; }
  if (THREAD_KINDS.includes(kind)) { const t = foldThread(state, row); state.seq = row.seq; return t; }
  if (TASK_KINDS.includes(kind)) { const t = foldTaskRequest(state, row); state.seq = row.seq; return t; }
  if (DELIVERABLE_KINDS.includes(kind)) { const t = foldDeliverable(state, row); state.seq = row.seq; return t; }
  if (AWS_KINDS.includes(kind)) { const t = foldAwsRequest(state, row); state.seq = row.seq; return t; }
  if (ARTIFACT_KINDS.includes(kind)) { const t = foldArtifact(state, row); state.seq = row.seq; return t; }
  if (MANIFEST_KINDS.includes(kind)) { const t = foldManifest(state, row); state.seq = row.seq; return t; }
  // W-874: the week's support escalation dev, a GitHub login Alex names (dashboard or local-head).
  if (kind === 'escalation_dev') { state.escalationDev = payload.login ? { login: payload.login, at: observed.now, by: observed.by } : null; state.seq = row.seq; return null; }
  if (kind === 'feature_toggle') { if (FEATURE_TOGGLES.includes(payload.name)) state.toggles = { ...state.toggles, [payload.name]: { enabled: !!payload.enabled, at: observed.now, by: observed.by } }; state.seq = row.seq; return null; }
  if (RESTART_KINDS.includes(kind)) { foldRestart(state, row, observed); state.seq = row.seq; return null; }
  // W-1026: a stream switched off takes no new dispatches until it is switched back on.
  if (kind === 'stream_off') { const off = { ...state.streamsOff }; if (payload.off) off[payload.stream] = { at: observed.now, by: observed.by, why: payload.why || null }; else delete off[payload.stream]; state.streamsOff = off; state.seq = row.seq; return null; }
  // W-1232: Claude failed over to Codex (on: a quota stop or a person), or back (off: by hand).
  if (kind === 'failover') { state.failover = payload.on ? { at: observed.now, by: observed.by, why: payload.why || null, ...payload.from && { from: payload.from } } : null; state.seq = row.seq; return null; }
  if (kind === 'quota_park') { state.quotaPark = payload.on ? { at: observed.now, by: observed.by, why: payload.why || null } : null; state.seq = row.seq; return null; }
  if (kind === 'support_pause') { state.supportPause = payload.paused ? { at: observed.now, by: observed.by } : null; state.seq = row.seq; return null; }
  if (kind === 'message' || kind === 'ack_message') { const m = foldMessage(state, row); state.seq = row.seq; return m; }
  if (['ask', 'answer', 'route', 'question_ack', 'question_verify', 'question_close', 'question_amend', 'question_route', 'question_reply', 'question_supersede'].includes(kind)) {
    const q = foldQuestion(state, row);
    // The last answer frees a record waiting in clarification, by the same rule as triage (V1 did this after every answer).
    const w = state.work[state.questions[q]?.work];
    // W-640: a reply to a factory question belongs to that question, not feedback for a fixes round.
    if (kind === 'question_reply' && w) state.work[w.id] = replyToQuestion(w, payload.id, q, observed);
    if (['answer', 'question_verify'].includes(kind) && w?.phase === 'clarification' && !w.waitingOn) {
      const next = W.syncIntake(w, { bucket: w.triage?.bucket || 'clarify', openQuestions: derivedCtx(state, w.id, { now: observed.now }).openQuestions });
      if (next.phase !== w.phase) state.work[w.id] = { ...next, updates: [...w.updates, { at: observed.now, by: observed.by, text: `Questions answered; ${next.phase === 'ready' ? 'ready to queue' : `back to ${next.phase}`}.` }] };
    }
    // W-677: Alex's sign-off that the customer's case is fixed closes the merged support record.
    const cq = state.questions[q];
    if (kind === 'answer' && cq?.checkpoint === 'confirmed' && cq.answer?.choice === 'a' && w?.phase === 'awaiting_confirmation')
      state.work[w.id] = { ...w, phase: 'done', completion: { ...w.completion, confirmed: { question: q, by: observed.by, at: observed.now } }, updates: [...w.updates, { at: observed.now, by: observed.by, text: `Done: the customer's case is confirmed fixed (${q}). Not closed in Teamwork.` }] };
    // An answered or closed question releases a record wait that names it (W-375), from ANSWER_RELEASES_FROM for replay.
    if (observed.now >= ANSWER_RELEASES_FROM && state.questions[q]?.status !== 'open')
      for (const r of Object.values(state.work)) if (r.waitingOn?.who === q)
        state.work[r.id] = { ...r, waitingOn: null, updates: [...r.updates, { at: observed.now, by: observed.by, text: `No longer waiting on ${q}: it is ${state.questions[q].status}.` }] };
    finish(state, row, observed, null, supervisors);
    return q;
  }
  if (kind === 'rename_seat') {
    // A seat's label is an exact string everywhere it's stored (stream, owners, askers, keys); free text keeps the old name.
    const swap = v => v === payload.from ? payload.to : Array.isArray(v) ? v.map(swap)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k === payload.from ? payload.to : k, swap(x)])) : v;
    Object.assign(state, swap(state)); state.seq = row.seq; return null;
  }
  if (kind === 'observe_source') { const t = observeSource(state, payload, observed); finish(state, row, observed, t, supervisors); return t; }
  const ctx = id ? { ...observed, ...derivedCtx(state, id, { now: observed.now }) } : observed;
  const cur = id && (state.work[id] || (() => { throw new Error(`There is no work item ${id}.`); })());
  let touched = id;
  switch (kind) {
    case 'create': touched = create(state, payload, ctx); break;
    case 'update': {
      // addAliases merges keys into the record's aliases (a check it tracks, W-510) instead of replacing them.
      const { addAliases, ...rest } = payload, fields = addAliases ? { ...rest, aliases: [...new Set([...(cur.aliases || []), ...addAliases])] } : payload;
      const claim = fields.links?.pr && claimPr(state, id, fields.links.pr);
      if (claim) state.work[claim.absorb] = W.applyEvent(state.work[claim.absorb], { type: 'absorb', into: id }, ctx).work;
      state.work[id] = W.updateWork(cur, claim ? { ...fields, aliases: [...new Set([...(fields.aliases || cur.aliases || []), claim.key])] } : fields, ctx);
      break;
    }
    case 'source_gone': {
      const w = structuredClone(cur);
      w.upstream = 'gone';
      w.updates.push({ at: ctx.now, by: ctx.by, text: w.source.type === 'pr' ? 'No unresolved feedback on the PR any more (or it closed). Record kept.' : 'No longer in your open Teamwork tasks. Record kept.' });
      state.work[id] = w;
      break;
    }
    case 'event': {
      const { work, spawn } = W.applyEvent(cur, payload, ctx);
      state.work[id] = work;
      if (spawn) work.updates.at(-1).text += ` (${create(state, spawn, ctx)})`;
      // The absorbing record takes the absorbed one's source key, so pollers find it there.
      const into = payload.type === 'absorb' ? payload.into : payload.type === 'withdraw' ? payload.duplicateOf || coveredBy(state, id, cur, payload, ctx) : null;
      // From W-474 a main-CI record's ci: aliases move too (W-467 held two checks).
      const keys = [cur.source?.key, ...(ctx.now >= COVERED_BY_FROM ? (cur.aliases || []).filter(k => k.startsWith('ci:')) : [])].filter(Boolean);
      if (into && keys.length && state.work[into]) state.work[into] = { ...state.work[into], aliases: [...new Set([...(state.work[into].aliases || []), ...keys])] };
      // ...and its PR link when it has none, or the ready gate never sees that PR (W-418: W-359 waited 24h on #8699).
      if (into && ctx.now >= DUP_PR_FROM && cur.links?.pr && state.work[into] && !state.work[into].links?.pr) state.work[into] = { ...state.work[into], links: { ...state.work[into].links, pr: cur.links.pr } };
      if (ctx.now >= SHARED_REVIEW_FROM && cur.phase !== 'ready_for_human' && work.phase === 'ready_for_human') settlePartners(state, id, ctx);
      if (ctx.now >= SHARED_PR_REVIEW_FROM && payload.type === 'review' && payload.result === 'clean' && !payload.sharedFrom) sharePrReview(state, id, payload, ctx);
      // The request ack is the seat's answer to the message about it; a still-open message would wake the seat for nothing.
      if (payload.type === 'ack') for (const m of Object.values(state.messages))
        if (!m.ackedAt && m.about?.requests === `${id}/${payload.requestId}`) state.messages[m.id] = { ...m, ackedAt: ctx.now, ackedBy: payload.by, outcome: 'request acked' };
      break;
    }
    case 'observe_head': state.work[id] = W.observeHead(cur, payload, ctx); break;
    case 'observe_health': state.work[id] = W.observeHealth(cur, payload, ctx); break;
    case 'observe_project': state.work[id] = { ...cur, project: { id: String(payload.id), name: String(payload.name) } }; break;
    case 'unverify_head': state.work[id] = W.unverifyHead(cur, ctx); break;
    case 'sync_intake': {
      // Open questions come from the fold, never from the caller.
      state.work[id] = { ...W.syncIntake(cur, { bucket: payload.bucket, openQuestions: ctx.openQuestions }), triage: { bucket: payload.bucket, by: ctx.by, at: ctx.now, note: payload.note || null } };
      if (payload.note) state.work[id] = { ...state.work[id], updates: [...cur.updates, { at: ctx.now, by: ctx.by, text: `Triaged ${payload.bucket} by ${ctx.by}: ${payload.note}` }] };
      break;
    }
    default: throw new Error(`Unknown command kind "${kind}".`);
  }
  finish(state, row, observed, touched, supervisors);
  return touched;
}

const STREAM_FOLLOWS_FROM = '2026-12-03T18:30:00.000Z', ASSIGN_MOVES_STREAM_FROM = '2026-12-29T01:00:00.000Z';
function finish(state, row, observed, touched, supervisors) {
  // A record takes its stream once, from a supervisor that owns or owned it, so owner and stream never drift apart.
  const t = state.work[touched];
  if (t && !t.stream) { const s = inferStream(t, observed.supervisors || []); if (s) state.work[touched] = { ...t, stream: s }; }
  // W-777: a supervisor starting a round on another stream's record takes the record to its stream, so the queue counts the stream really running it.
  const p = row.payload || {}, started = row.kind === 'event' && ((p.type === 'assign' && p.status === 'started') || (p.type === 'progress' && p.stage === 'started'));
  const live = started && t?.assignments?.find(a => a.id === p.assignmentId && ['started', 'blocked'].includes(a.status));
  if (live && t.stream && t.stream !== observed.by && !t.streamPin && (observed.supervisors || []).includes(observed.by) && observed.now >= STREAM_FOLLOWS_FROM)
    state.work[touched] = { ...t, stream: observed.by, updates: [...t.updates, { at: observed.now, by: 'board', text: `Stream moved from ${t.stream} to ${observed.by}: it started ${live.id} there.` }] };
  // W-1394 (W-1000 R7): a job queued for another stream's supervisor takes the record there, so its queue slot holds that stream.
  const to = row.kind === 'event' && p.type === 'assign' && p.status === 'queued' && p.owner, moved = state.work[touched];
  if (to && moved?.stream && moved.stream !== to && (observed.supervisors || []).includes(to) && observed.now >= ASSIGN_MOVES_STREAM_FROM)
    state.work[touched] = { ...moved, stream: to, updates: [...moved.updates, { at: observed.now, by: 'board', text: `Stream moved from ${moved.stream} to ${to}: ${p.assignmentId} was queued for it.` }] };
  // A record waiting on another W-n is released once that record is done or cancelled, as an answered question releases (W-375).
  if (t && W.TERMINAL.includes(t.phase) && observed.now >= RECORD_RELEASES_FROM)
    for (const r of Object.values(state.work)) if (r.waitingOn?.who === t.id)
      state.work[r.id] = { ...r, waitingOn: null, updates: [...r.updates, { at: observed.now, by: observed.by, text: `No longer waiting on ${t.id}: it is ${t.phase}.` }] };
  // Ready labels drop as soon as a dependency regresses, not only on the item's own events. Never pass on this row's observations.
  const ready = Object.keys(state.work).filter(wid => ['ready_for_human', 'awaiting_human_approval'].includes(state.work[wid].phase));
  if (ready.length) {
    scan = scanIndex(state.work);
    try { for (const wid of ready) state.work[wid] = W.normalize(state.work[wid], { now: observed.now, by: 'board', ...derivedCtx(state, wid, { now: observed.now }) }); } finally { scan = null; }
  }
  state.seq = row.seq;
}

// One PR's internal review counts once for every record on it (W-438): when one passes, its same-work partners on that PR
// settle the findings that review round raised. Gated for replay.
const SHARED_REVIEW_FROM = '2026-11-12T02:30:00.000Z';
function settlePartners(state, id, ctx) {
  const w = state.work[id], heads = w.reviews.map(r => r.head);
  for (const pid of sameWorkPartners(state.work, id)) {
    const p = state.work[pid];
    if (!p || W.TERMINAL.includes(p.phase) || !p.links?.pr || prKey(p.links.pr) !== prKey(w.links?.pr)) continue;
    const open = p.findings.filter(f => f.status === 'open' && heads.some(h => W.sameSha(h, f.reviewHead)));
    if (!open.length) continue;
    const note = `Settled on ${id} (same PR): its internal review passed at ${w.head}.`;
    const next = { ...p, findings: p.findings.map(f => open.includes(f) ? { ...f, status: 'resolved', note, at: ctx.now } : f), updates: [...p.updates, { at: ctx.now, by: 'board', text: `Findings ${open.map(f => f.id).join(', ')} ${note}` }] };
    state.work[pid] = W.normalize(next, { now: ctx.now, by: 'board', ...derivedCtx(state, pid, { now: ctx.now }) });
  }
}

// W-628: a clean internal review is of the PR, so every other live record on that PR at the same head takes it. Gated for replay.
const SHARED_PR_REVIEW_FROM = '2026-11-20T21:30:00.000Z';
function sharePrReview(state, id, e, ctx) {
  const key = prKey(state.work[id].links?.pr);
  if (!key) return;
  for (const p of Object.values(state.work)) {
    if (p.id === id || W.TERMINAL.includes(p.phase) || prKey(p.links?.pr) !== key || !W.sameSha(p.head, e.head) || p.reviews.some(r => W.sameSha(r.head, e.head) && r.result === 'clean')) continue;
    try { state.work[p.id] = W.applyEvent(p, { type: 'review', head: p.head, by: `${e.by} (on ${id}, same PR)`, result: 'clean', link: e.link || null, sharedFrom: id }, ctx).work; } catch { /* not waiting for review */ }
  }
}

// A task or PR seen by a poller: refresh its record, attach it to the record that carries it, or open a new one.
// From here a live record that links a Teamwork task URL is that task's record (W-353: W-352 and W-354 were one task). Gated for replay.
const ANSWER_RELEASES_FROM = '2026-11-10T22:45:00.000Z';
const RECORD_RELEASES_FROM = '2026-12-08T23:30:00.000Z';
const TW_LINK_FROM = '2026-11-10T19:15:00.000Z';
const twLinked = (state, item) => item.kind === 'task' && Object.values(state.work).find(w => !W.TERMINAL.includes(w.phase) && !w.source?.key?.startsWith('tw-')
  && `tw-${String(w.links?.source || '').match(/teamwork\.com\/app\/tasks\/(\d+)/)?.[1]}` === item.id);

function observeSource(state, item, ctx) {
  const idx = sourceIndex(state), linked = ctx.now >= TW_LINK_FROM && !idx.has(item.id) && twLinked(state, item);
  const o = linked ? { id: linked.id, why: 'this record links the task' } : ownerOf(state, item, idx, ctx.now);
  if (!o) {
    const id = create(state, { title: item.title, kind: item.kind === 'task' ? 'build' : 'pr-feedback', source: { type: item.kind === 'task' ? 'teamwork' : 'pr', key: item.id } }, ctx);
    state.work[id] = refresh(state.work[id], item, parseAcs, ctx.now);
    return id;
  }
  const w = state.work[o.id];
  if (w.source?.key === item.id) { state.work[o.id] = refresh(w, item, parseAcs, ctx.now); return o.id; }
  // A re-cut whose key the record already holds (W-801 absorbed into W-671) still takes the PR link.
  if (o.recut || ((w.aliases || []).includes(item.id) && isRecut(w, item, ctx.now))) {
    const why = o.recut ? o.why : `it is a re-cut on ${item.branch}, replacing ${w.links.pr}`;
    const was = w.links.pr, unlinked = W.updateWork(w, { links: { ...w.links, pr: null } }, ctx);
    state.work[o.id] = W.updateWork(unlinked, { aliases: [...new Set([...(w.aliases || []), prKey(was), item.id].filter(Boolean))], links: { ...unlinked.links, pr: item.url, branch: item.branch } }, ctx);
    state.work[o.id].updates.at(-1).text += ` ${item.ref} joined: ${why} (W-802).`;
    return o.id;
  }
  if ((w.aliases || []).includes(item.id)) {
    if (item.kind === 'pr' && !w.links?.pr && !W.TERMINAL.includes(w.phase) && ctx.now >= DUP_PR_FROM) {
      state.work[o.id] = W.updateWork(w, { links: { pr: item.url, ...(w.links?.branch ? {} : { branch: item.branch }) } }, ctx);
      state.work[o.id].updates.at(-1).text += ` ${item.ref} linked: this record holds its key (W-418).`;
    }
    return o.id;
  }
  // Joining a record (e.g. a task's own PR, by branch): the key becomes an alias; the record keeps its title and an existing PR link.
  state.work[o.id] = W.updateWork(w, { aliases: [...(w.aliases || []), item.id], ...(item.kind === 'pr' && !w.links?.pr ? { links: { pr: item.url, branch: item.branch } } : {}), ...(linked && item.support ? { support: true } : {}) }, ctx);
  state.work[o.id].updates.at(-1).text += ` ${item.ref} joined: ${o.why}.`;
  // A coordinated job's other records carry the same PR, related to the one that holds its key (W-712).
  for (const x of o.also || []) {
    state.work[x] = W.updateWork(state.work[x], { links: { ...state.work[x].links, pr: item.url, branch: item.branch } }, ctx);
    state.work[x].updates.at(-1).text += ` ${item.ref} linked: same branch as ${o.id}, which holds its key (W-712).`;
    for (const [a, b] of [[x, o.id], [o.id, x]]) if (!(state.work[a].related || []).some(r => r.to === b)) state.work[a].related = [...(state.work[a].related || []), { to: b, kind: 'same-work', evidence: `${item.ref} on shared branch ${item.branch}`, at: ctx.now, by: ctx.by }];
  }
  return o.id;
}

/** W-840: fold every logged event with this code, read-only, so a restart can refuse code the live log won't replay under. */
/** Every event row, read in one pass with the database closed after: an open reader blocks the live server's writes (W-884). */
export function readEvents(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT * FROM events ORDER BY seq').all(); } finally { db.close(); }
}

export function replayCheck(path, opts = {}) {
  const s = emptyState();
  let row;
  try {
    for (row of readEvents(path)) fold(s, { ...row, payload: JSON.parse(row.payload), ctx: JSON.parse(row.ctx) }, opts);
    return { ok: true, events: s.seq };
  } catch (e) {
    return { ok: false, seq: row?.seq ?? null, target: row?.target ?? null, error: e.message };
  }
}

export function openStore(path = ':memory:', opts = {}) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE, at TEXT NOT NULL, by TEXT NOT NULL,
    kind TEXT NOT NULL, target TEXT, payload TEXT NOT NULL, ctx TEXT NOT NULL)`);
  const rows = () => db.prepare('SELECT * FROM events ORDER BY seq').all()
    .map(r => ({ ...r, payload: JSON.parse(r.payload), ctx: JSON.parse(r.ctx) }));
  const replay = () => { const s = emptyState(); for (const r of rows()) fold(s, r, opts); return s; };
  let state = replay();

  return {
    get state() { return state; },
    rows,
    replay,
    /**
     * Decide and record commands, all or none: a refused command writes nothing. A repeated eventId is applied once.
     * Payloads round-trip through JSON so the live state is exactly what a replay rebuilds.
     * @param cmds [{kind, target?, payload, eventId?, ctx?}] (a command's own ctx adds observations) @param ctx {now, by, ...observations}
     * @returns [{id, seq, duplicate?}]
     */
    appendAll(cmds, ctx) {
      if (!ctx?.now || !ctx?.by) throw new Error('A command needs ctx.now and ctx.by.');
      // The supervisor list is recorded per row, so a replay never re-derives streams from today's config.
      const observe = c => ({ ...Object.fromEntries(OBSERVED.filter(k => c[k] !== undefined).map(k => [k, c[k]])), ...(opts.supervisors?.length ? { supervisors: opts.supervisors } : {}) });
      // ponytail: clones the whole state per call (3.9 ms measured on the 1.1 MB V1 state); fold into a scratch copy of the touched records if appends get hot.
      const next = structuredClone(state), out = [], rowsToWrite = [];
      for (const cmd of cmds) {
        if (cmd.eventId && db.prepare('SELECT seq FROM events WHERE event_id = ?').get(cmd.eventId)) { out.push({ id: cmd.target, duplicate: true }); continue; }
        const row = { seq: next.seq + 1, kind: cmd.kind, target: cmd.target || null, payload: JSON.parse(JSON.stringify(cmd.payload === undefined ? {} : cmd.payload)), ctx: observe({ ...ctx, ...cmd.ctx, now: ctx.now, by: ctx.by }) };
        out.push({ id: fold(next, row, opts), seq: row.seq });
        rowsToWrite.push([cmd.eventId || null, row]);
      }
      db.exec('BEGIN');
      try {
        for (const [eventId, row] of rowsToWrite) db.prepare('INSERT INTO events (seq, event_id, at, by, kind, target, payload, ctx) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(row.seq, eventId, ctx.now, ctx.by, row.kind, row.target, JSON.stringify(row.payload), JSON.stringify(row.ctx));
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      state = next;
      return out;
    },
    append(cmd, ctx) { return this.appendAll([cmd], ctx)[0]; },
    close: () => db.close(),
  };
}

function replyToQuestion(w, replyId, q, ctx) {
  const findings = (w.findings || []).map(f => f.status === 'open' && f.source?.type === 'comments' && f.source.ids?.length === 1 && f.source.ids[0] === replyId
    ? { ...f, status: 'resolved', note: `Settled: that comment replied to ${q}.` } : f);
  // Unseen yet: a settled finding carrying its id keeps the next GitHub or Teamwork read from raising it.
  if (!findings.some(f => f.source?.ids?.includes(replyId))) findings.push({ id: `F${findings.length + 1}`, text: `A reply to ${q}.`, severity: null, status: 'resolved', reviewHead: null, note: `Settled: it replied to ${q}.`, source: { type: 'comments', ids: [replyId], at: ctx.now } });
  return { ...w, findings };
}
