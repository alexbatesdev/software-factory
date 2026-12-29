import { QUESTION_ID } from './questions.mjs';
import { AGENT_NAME, streamAgent, isCodex, reviewAgent, takesReview, workerTuning, codexReviewTuning } from './agents.mjs';
// Auto-dispatch (Alex, 2026-10-28): which ready or queued records start themselves this tick, and why the rest wait.
// Pure: the server applies the plan through ordinary events and logs each one on its record.
import { routeOf, currentRequest } from './notifier.mjs';
import { prKey } from './units.mjs';
import { BUILDING, REVIEWING, TERMINAL, LIVE_ASSIGNMENT, isFactoryWork, parked, trackOf, queueOrder, scoredOrder, isHotfix, needsPrApproval, DEFAULT_REPO, enteredAt, sameWorkPartners } from './work.mjs';

const live = w => (w.assignments || []).some(a => a.kind !== 'review' && LIVE_ASSIGNMENT.includes(a.status));
const pendingDispatch = w => (w.requests || []).some(r => r.type === 'dispatch' && !r.ack);
const takenUp = w => (w.requests || []).some(r => r.type === 'dispatch' && ['received', 'done'].includes(r.ack?.outcome));
const runs = w => (w.assignments || []).some(a => a.kind !== 'review' && ['started', 'blocked'].includes(a.status));
// Queued by assign alone (local-head, the factory lead): nobody has been told yet, so it still needs its dispatch request (W-482).
const unrequested = w => w.phase === 'queued' && !pendingDispatch(w) && !takenUp(w) && !runs(w);
// One factory queue (Alex 11-16, W-505): a fixes or review request no worker has started and no stream has been told of
// waits for the next free stream, not for the stream that built the record.
const liveJob = w => (w.assignments || []).some(a => ['started', 'blocked'].includes(a.status) && !parked(a));
// A queued job beside an unacked request (W-533) is still waiting for a stream: nobody has taken the round up yet.
export const waitingRequest = (w, told = new Set()) => !liveJob(w)
  && (w.requests || []).find(r => ['fixes', 'review'].includes(r.type) && currentRequest(w, r) && !told.has(`${w.id}/${r.id}`)) || null;
// A stream is busy while its worker has a job: building or fixing, a live work assignment, or a dispatch not yet started
// (unacked, or acked before the supervisor records it started: W-554).
const active = told => w => ((BUILDING.includes(w.phase) && !roundDone(w)) || live(w) || (w.phase === 'queued' && (pendingDispatch(w) || takenUp(w)))) && !unrequested(w) && !waitingRequest(w, told);

/**
 * The agent a job fits (W-557, Alex 11-18), or null for no preference. Codex: rounds whose brief is the spec (fixes,
 * PR feedback, red CI, a Sentry fix the scout proposed). Claude: planning, research and discovery. A record's model or
 * effort override wins (no preference); reviews run on config.reviewAgent and are decided in place() (W-556).
 */
export function preferredAgent(w, job, byId = new Map()) {
  if (w.model || w.effort) return null;
  if (job?.type === 'fixes' || w.kind === 'pr-feedback' || w.source?.by === 'board (ci)' || byId.get(w.proposedFrom)?.kind === 'scout') return 'codex';
  if (w.repo === 'project-planning' || ['research', 'discovery'].includes(w.kind)) return 'claude';
  return null;
}
const FALLBACK_MS = 20 * 60000;

/** A stream with `repos` {name: checkout} (a host stream, TB-159) works only those repos; the sbx streams work everything else. */
export function canTake(w, label, supervisors) {
  // A host stream names its repos, and branches inside other repos (Mutation work, 11-09) that need the host.
  const has = s => (!!s?.repos && Object.hasOwn(s.repos, w.repo ?? '')) || (!!s?.branches && new RegExp(s.branches).test(w.links?.branch || ''));
  return supervisors[label]?.repos || supervisors[label]?.branches ? has(supervisors[label]) : !Object.values(supervisors).some(has);
}

// Work blocked on a person holds no stream (Alex: keep workers on unblocked work while a part waits), unless an agent is on it.
const onAlex = w => w.openQuestions > 0 && !(w.assignments || []).some(a => ['started', 'blocked'].includes(a.status));
// Work parked on a named blocker holds no stream either; once the blocker clears it resumes ahead of new work.
// W-827: so does a record its supervisor parked itself (record-level wait) with no job queued or running.
const parkedOnly = w => ((w.assignments || []).some(parked) || !!w.waitingOn) && !(w.assignments || []).some(a => ['queued', 'started'].includes(a.status));
// A Sentry scout never holds a stream either: real work always wins (Alex, 11-09); the scout just finishes.
// A record whose every assignment ended (cancelled or superseded) has no job, whatever its phase still says (W-770: W-693).
const ended = w => !!w.assignments?.length && w.assignments.every(a => ['cancelled', 'superseded'].includes(a.status));
const holdsNone = w => w.kind === 'scout' || onAlex(w) || parkedOnly(w) || ended(w);
// W-784 (W-699 R11), W-1394 (W-708 R59 cancelled): a building phase whose last work round ended, with no round queued or running and its last request
// settled by that round, holds no stream; what comes next (a review, a heal) is queued on its own.
const roundDone = w => {
  const work = (w.assignments || []).filter(a => a.kind !== 'review'), last = work.at(-1);
  if (!last || !['done', 'cancelled', 'superseded'].includes(last.status) || work.some(a => LIVE_ASSIGNMENT.includes(a.status))) return false;
  const r = (w.requests || []).filter(x => ['fixes', 'dispatch'].includes(x.type)).at(-1);
  return !r || ['done', 'declined'].includes(r.ack?.outcome) || (!!r.ack && (last.history?.at(-1)?.at || '') > r.ack.at);
};
// An internal review runs on the stream's own worker (Alex, 10-28), so it holds the stream; a reviewer pane's doesn't.
const running = (workers, told) => w => (BUILDING.includes(w.phase) && !waitingRequest(w, told) && !roundDone(w)) || (w.assignments || []).some(a => (a.kind !== 'review' || workers.has(a.owner)) && ['started', 'blocked'].includes(a.status));
const workersOf = cfg => new Set(Object.values(cfg.supervisors || {}).map(s => s?.worker).filter(Boolean));

const prRepo = w => prKey(w.links?.pr)?.replace(/-\d+$/, '');
const openConflict = w => (w.findings || []).find(f => f.status === 'open' && f.source?.type === 'conflict');
const stackParent = (w, job, works) => {
  const mine = openConflict(w), base = job?.type === 'fixes' && job.findings?.includes(mine?.id) && mine.source.base;
  return base ? works.find(o => o.id !== w.id && !TERMINAL.includes(o.phase) && o.links?.branch === base && prRepo(o) && prRepo(o) === prRepo(w) && openConflict(o) && !o.waitingOn) || null : null;
};
/** Busy streams and what holds each: running work first, then queued assignments and unacked dispatches, then draining. */
export function busyStreams(works, cfg) {
  const labels = Object.keys(cfg.supervisors || {}), busy = new Map();
  const told = cfg.toldRequests || new Set();
  for (const pass of [running(workersOf(cfg), told), active(told)]) for (const w of works) { const to = routeOf(w, labels); if (to && !holdsNone(w) && pass(w) && !busy.has(to)) busy.set(to, w.id); }
  // A draining stream (its worker is due a recycle) takes nothing new, priority work included.
  for (const [to, why] of cfg.drain || []) busy.set(to, why);
  return busy;
}

/** The started job a stream's worker holds, if any: a retune restarting that worker would kill it (W-987). */
export const startedOn = (works, labels) => Object.values(works).flatMap(w => (w.assignments || []).filter(a => a.status === 'started' && labels.includes(a.owner)).map(a => `${w.id}/${a.id}`))[0] || null;

/** Streams that can't start a job: an sbx worker with no pane or no `sbx exec` in it (W-698, fleet/herdr.mjs sandboxOf), or a worker or supervisor waiting on a login (W-1376). */
export function workersDown(units, supervisors) {
  const down = new Map();
  for (const [to, s] of Object.entries(supervisors || {})) {
    const sup = units.find(u => u.supervisor?.label === to)?.supervisor;
    if (sup?.loginNeeded) down.set(to, `${to} needs a login ("${sup.loginNeeded}")`);
    if (!s?.worker) continue;
    const w = units.find(u => u.worker?.label === s.worker)?.worker;
    if (!w) down.set(to, `${s.worker} has no pane`);
    else if (w.down || !w.sandbox) down.set(to, `${s.worker} isn't running (its pane is up, its sandbox process is not)`);
    else if (w.loginNeeded) down.set(to, `${s.worker} needs a login ("${w.loginNeeded}")`);
  }
  return down;
}

const worked = w => (w.assignments || []).some(a => a.kind !== 'review' && ['started', 'blocked', 'done'].includes(a.status));
const STREAM_LOAD = ['queued', ...BUILDING, ...REVIEWING];

/**
 * The stream that must take this record, if any (decision 8): one Alex pinned, the stream that already worked on it,
 * or the stream of a live record it is stacked on, parented to or the same work as. Otherwise any stream may.
 */
export function boundStream(w, byId, labels) {
  if (w.streamPin && routeOf(w, labels)) return { to: w.stream, why: `pinned by ${w.streamPin.by}` };
  if (liveJob(w) && routeOf(w, labels)) return { to: w.stream, why: 'its worker is mid-job on it' };
  const near = [w.parent, ...sameWorkPartners(Object.fromEntries(byId), w.id), ...(w.deps || [])]
    .map(id => byId.get(id)).filter(o => o && !TERMINAL.includes(o.phase) && liveJob(o) && routeOf(o, labels));
  return near.length ? { to: near[0].stream, why: `${near[0].id} shares its branch` } : null;
}

/** Load per stream: its records holding or waiting for its worker. */
export function streamLoad(works, labels) {
  const load = Object.fromEntries(labels.map(l => [l, 0]));
  for (const w of works) { const to = routeOf(w, labels); if (to && w.kind !== 'scout' && STREAM_LOAD.includes(w.phase)) load[to]++; }
  return load;
}

/** The plan entries that record a dispatch (W-913): a retune only restarts the worker, and the next tick dispatches. */
export const dispatches = plan => plan.filter(p => ['queue', 'request'].includes(p.action));
export const heldRoundRequests = plan => new Set(plan.filter(p => p.request && (!p.action || p.action === 'retune')).map(p => p.request));
export const ignoresDispatch = (cfg, w, round) => (round || !w.alexAsked)
  && (cfg.ignoreRepos || []).some(repo => repo === w.repo || w.links?.pr?.includes(`/${repo}/pull/`));
export const dispatchPastQuestions = job => job?.type === 'review' || (job?.type === 'fixes' && job.by === 'github');

/**
 * @param works server work views (openQuestions, openDeps, intakeHold included)
 * @param cfg {supervisors: {label: {...}}, exclude: [W-n], drain: Map(stream → reason) for streams taking no new work}; config order breaks load ties
 * @param fleet {terminals: [pane labels running in Terminals]}
 * @returns [{id, action: 'queue'|'request'|null, owner?, reason}] for every ready/queued record not already with its supervisor
 */
export function autoDispatchPlan(works, cfg, { terminals = [] } = {}) {
  const labels = Object.keys(cfg.supervisors || {});
  const busy = busyStreams(works, cfg), workers = workersOf(cfg), told = cfg.toldRequests || new Set(), isRunning = running(workers, told);
  // Priority work (priority 1) cuts in behind whatever a stream is running, ahead of anything queued there.
  const runningOn = new Map();
  for (const w of works) { const to = routeOf(w, labels); if (to && !holdsNone(w) && isRunning(w) && !runningOn.has(to)) runningOn.set(to, w.id); }
  for (const [to, why] of cfg.drain || []) runningOn.set(to, why);
  const out = [], byId = new Map(works.map(w => [w.id, w])), load = streamLoad(works, labels);
  const retune = (w, to, kind, request) => {
    const worker = cfg.supervisors[to]?.worker;
    if (!worker || (kind && (kind !== 'review' || !isCodex(cfg.supervisors, to)))) return false;
    const want = kind === 'review' ? codexReviewTuning(cfg, w) : workerTuning(cfg, streamAgent(cfg.supervisors, to), w);
    const have = { model: null, effort: null, ...cfg.running?.[to] };
    if (want.model === have.model && want.effort === have.effort) return false;
    out.push({ id: w.id, action: 'retune', to, want, ...(request && { request }), reason: `${worker} restarts first with model ${want.model || 'default'}, effort ${want.effort || 'default'}` });
    return true;
  };
  const order = works.filter(w => (['ready', 'queued'].includes(w.phase) && !(w.phase === 'queued' && !unrequested(w))) || waitingRequest(w, told))
    .sort(cfg.score ? scoredOrder(works, cfg.score) : queueOrder);
  // W-628: one internal review per PR at a time, and none while another record's job on that PR is moving its head.
  const reviewing = new Map(), onPr = w => w.links?.pr && prKey(w.links.pr);
  for (const o of works) if (onPr(o) && !TERMINAL.includes(o.phase) && (o.assignments || []).some(a => a.kind === 'review' && ['started', 'blocked'].includes(a.status) && !parked(a))) reviewing.set(onPr(o), o.id);
  const place = w => {
    const job = waitingRequest(w, told);
    const wait = reason => out.push({ id: w.id, action: null, reason, ...(job ? { request: `${w.id}/${job.id}` } : {}) });
    const holds = w.kind !== 'scout' && (w.priority === 1 || isHotfix(w)) ? runningOn : busy;
    const track = trackOf(w, cfg);
    if (track === 'excluded') { wait('Excluded in config.autoDispatch.exclude'); return; }
    if (track === 'trusted-review') { wait('a trusted review, not stream work'); return; }
    if (isFactoryWork(w)) { wait('a factory record: the factory developer builds it'); return; }
    // W-926 as Alex narrowed it (12-09 01:20Z): only the job Alex asked for in his own words; reviews and fix rounds there are agent judgment, so they wait for him (W-982).
    if (ignoresDispatch(cfg, w, job)) { wait(`${w.repo || 'its PR\'s repo'} is a repo the factory ignores except for a job Alex asked for in his own words (W-926)${job ? `: its ${job.type || 'request'} waits for Alex` : ''}`); return; }
    if (w.intakeHold) { wait(`intake hold by ${w.intakeHold.by}`); return; }
    // A project's task starts only once the project is ready for it (projects phase B, Alex 11-16).
    if (!job && w.projectGate && !w.projectGate.ready) { wait(`project ${w.projectGate.slug} isn't ready for it: ${w.projectGate.reasons.join('; ')}`); return; }
    if (w.owner && terminals.includes(w.owner)) { wait(`owner ${w.owner} runs in Terminals`); return; }
    // GitHub's fixes round (CI red, changes requested) reaches its supervisor anyway; it parks on a question if it needs one (W-544, W-566).
    // A review reads the PR as it stands; an open question holds only the findings it names (W-734).
    const pastQuestions = dispatchPastQuestions(job);
    // A waiting round's derived wait names its stream picking it up, which is this queue, not a blocker; a question doesn't hold GitHub's round.
    if (w.waitingOn && !(job && (labels.includes(w.waitingOn.who) || workers.has(w.waitingOn.who))) && !(pastQuestions && QUESTION_ID.test(w.waitingOn.who))) { wait(`waiting on ${w.waitingOn.who}: ${w.waitingOn.what}`); return; }
    // A host worker has a per-job label, so it counts as a worker when its stream's supervisor recorded it or handed it the job (W-602, W-911).
    const briefedBy = l => (w.assignments || []).some(a => a.owner === w.owner && (a.by === l || a.ownedBy === l));
    if (w.owner && !labels.includes(w.owner) && !workers.has(w.owner) && !(labels.includes(w.stream) && briefedBy(w.stream))) { wait(`owned by ${w.owner}, not a stream`); return; }
    if (job?.type === 'review' && onPr(w)) {
      const mover = works.find(o => o.id !== w.id && onPr(o) === onPr(w) && !TERMINAL.includes(o.phase) && liveJob(o));
      const a = mover && (mover.assignments || []).find(x => ['started', 'blocked'].includes(x.status) && !parked(x));
      if (mover) { wait(`${mover.id}'s ${a.kind} round (${a.id}) is running on this PR and will move its head; one review follows it (W-628)`); return; }
      const by = reviewing.get(onPr(w));
      if (by && by !== w.id) { wait(`${by}'s review covers this PR: one internal review per PR head (W-628)`); return; }
    }
    // W-1300: a stacked PR merges its base after the base PR has merged main in, or it is fixed against a stale parent.
    const parent = stackParent(w, job, works);
    if (parent) { wait(`its base ${parent.links.branch} (${parent.id}) conflicts too; its round goes first`); return; }
    if (w.openQuestions > 0 && !pastQuestions) { wait(`${w.openQuestions} open question(s)`); return; }
    if (w.openDeps?.length) { wait(`waiting on ${w.openDeps.join(', ')}`); return; }
    if (w.externalDeps?.length) { wait(`external dependency: ${w.externalDeps.map(d => d.text || d.ref).join('; ')}`); return; }
    if (needsPrApproval(w, cfg.prApproval)) { wait("needs Alex's go to open a new PR (dashboard: New PRs)"); return; }
    if (w.proposal && !w.links?.pr && w.prApproval && !(w.duplicateCheckedAt >= w.prApproval.at)) { wait('re-checking open PRs for a duplicate since the approval (W-471)'); return; }
    // The internal review is the pre-ready gate and runs on the review agent whichever agent built the PR (W-556).
    const fits = l => !(job?.type === 'review' && !takesReview(cfg, cfg.supervisors, l));
    const found = boundStream(w, byId, labels), bound = found && fits(found.to) ? found : null;
    // A stream that declined this record isn't sent it again unless someone pins it there (W-217).
    const declined = new Set((w.requests || []).filter(r => r.type === 'dispatch' && r.ack?.outcome === 'declined').map(r => r.ack.by));
    // A pin to a host stream is a person's deliberate choice (W-356: Alex put OSUP on the host); the host reaches every repo, a sandbox doesn't.
    const hostPin = w.streamPin && (cfg.supervisors[bound?.to]?.repos || cfg.supervisors[bound?.to]?.branches);
    if (bound && !hostPin && !canTake(w, bound.to, cfg.supervisors)) { wait(`${bound.to} can't work in ${w.repo || DEFAULT_REPO}; re-route it`); return; }
    if (bound && declined.has(bound.to) && !w.streamPin) { wait(`${bound.to} declined it; re-route or pin it`); return; }
    if (bound && holds.has(bound.to)) { wait(`${bound.to} is busy with ${holds.get(bound.to)}; waits its turn (${bound.why})`); return; }
    // ponytail: ties go to config order, not the stream idle longest; add last-dispatch times if one stream keeps winning ties.
    const here = routeOf(w, labels), mine = STREAM_LOAD.includes(w.phase) ? here : null;
    const cost = l => load[l] // this record's own slot doesn't count against its stream
      - (l === mine ? 1 : 0);
    const free = labels.filter(l => !holds.has(l) && !declined.has(l) && canTake(w, l, cfg.supervisors) && fits(l)).sort((a, b) => cost(a) - cost(b));
    // The agent that fits the job first; after FALLBACK_MS waiting, any free stream, so nothing starves (W-557).
    const wantAgent = bound ? null : preferredAgent(w, job, byId), agentOf = l => streamAgent(cfg.supervisors, l);
    const since = job?.at || w.triage?.at || w.createdAt, fallback = cfg.agentFallbackMs ?? FALLBACK_MS;
    const waited = !cfg.now || !since || Date.parse(cfg.now) - Date.parse(since) >= fallback;
    const fitting = wantAgent ? free.filter(l => agentOf(l) === wantAgent) : free;
    if (wantAgent && !fitting.length && free.length && !waited && labels.some(l => agentOf(l) === wantAgent && canTake(w, l, cfg.supervisors))) {
      wait(`waits for a ${AGENT_NAME[wantAgent]} stream (its kind of job); any free stream takes it after ${Math.round(fallback / 60000)} min`); return;
    }
    // Why a round left its own stream: busy, unable to take it, the wrong agent, or more loaded (W-613).
    const offStream = l => holds.has(l) ? `${l} is busy with ${holds.get(l)}` : !free.includes(l) ? `${l} can't take it` : !fitting.includes(l) ? `it prefers a ${AGENT_NAME[wantAgent]} stream` : `${l} has more work`;
    const to = bound?.to || (fitting.length ? fitting : free)[0];
    if (!to && labels.some(l => !holds.has(l) && !fits(l))) { wait(`an internal review runs on ${AGENT_NAME[reviewAgent(cfg)]}, and every ${AGENT_NAME[reviewAgent(cfg)]} stream is busy (${[...holds].filter(([l]) => fits(l)).map(([l, id]) => `${l} with ${id}`).join(', ')}); waits its turn`); return; }
    if (!to) { wait(`every stream is busy (${[...holds].map(([l, id]) => `${l} with ${id}`).join(', ')}); waits its turn`); return; }
    busy.set(to, w.id); runningOn.set(to, w.id);
    if (job?.type === 'review' && onPr(w)) reviewing.set(onPr(w), w.id);
    if (retune(w, to, job?.type, job && `${w.id}/${job.id}`)) return;
    if (job) { out.push({ id: w.id, action: to === w.stream ? 'deliver' : 'route', to, request: `${w.id}/${job.id}`, reason: `its ${job.type} round: ${to} is free${bound ? ` (${bound.why})` : to === w.stream || !w.stream ? '' : `, ${offStream(w.stream)}`}` }); return; }
    const flags = !cfg.supervisors[to]?.worker && (w.model || w.effort) ? `; start its worker with ${[w.model && `--model ${w.model}`, w.effort && `--effort ${w.effort}`].filter(Boolean).join(' ')}` : '';
    const spread = labels.map(l => `${l}: ${cost(l)}`).join(', ');
    if (mine) load[mine]--;
    load[to]++;
    const owner = to !== w.stream ? to : undefined;
    out.push({ id: w.id, action: w.phase === 'ready' ? 'queue' : 'request', owner, to,
      reason: `${isHotfix(w) ? 'production hotfix: ' : w.priority === 1 ? 'priority: ' : ''}${w.phase}, no open questions or dependencies, ${to} is free${bound ? ` (${bound.why})` : `, least loaded (${spread})`}${flags}` });
  };
  // Priority and support work go before any job not mid-flight, a parked job's resume included (Alex, 11-09); support first (W-680).
  const first = w => w.priority === 1 || w.support || isHotfix(w);
  // A job the factory paused for a disk recycle resumes before other parked work (W-571): it was stopped mid-round.
  const parkedJobs = works.filter(parkedOnly).sort((a, b) => (b.parked || []).some(x => x.cleared && x.recycle) - (a.parked || []).some(x => x.cleared && x.recycle));
  const resume = w => {
    const p = (w.parked || []).find(x => x.cleared), own = routeOf(w, labels);
    if (!p || !own) return;
    // A parked job isn't mid-flight, so support or priority work resumes on any free stream when its own is busy (W-313: W-671).
    // W-882: a vendor safety stop resumes only on a Claude stream, whatever the record was pinned to.
    const runs = l => !(p.safety && isCodex(cfg.supervisors, l));
    const moveOff = !runs(own) || (busy.has(own) && first(w) && !w.streamPin);
    const elsewhere = moveOff ? labels.find(l => l !== own && !busy.has(l) && canTake(w, l, cfg.supervisors) && runs(l)) || null : null;
    if (!runs(own) && !elsewhere) { out.push({ id: w.id, action: null, reason: `${p.why}; every Claude stream is busy, resumes on the next free one` }); return; }
    const to = elsewhere || own;
    if (busy.has(to)) { out.push({ id: w.id, action: null, reason: `${p.waitingOn} cleared; ${to} is busy with ${busy.get(to)}, resumes next` }); return; }
    busy.set(to, w.id); runningOn.set(to, w.id);
    if (w.assignments?.find(a => a.id === p.assignmentId)?.kind === 'review' && retune(w, to, 'review')) return;
    const worker = cfg.supervisors[to]?.worker || to;
    out.push({ id: w.id, action: 'resume', to, ...(elsewhere ? { from: own } : {}), ...(p.owner && p.owner !== worker ? { owner: worker } : {}), assignmentId: p.assignmentId, version: p.version,
      reason: `${p.why || `${p.waitingOn} cleared`}, ${to} is free${elsewhere && busy.has(own) ? ` (${own} is busy with ${busy.get(own)})` : ''}` });
  };
  // W-582: a round a supervisor queued for its own worker, with no worker live on the record, while its stream runs another
  // record's job: after the fallback wait it's offered to a free stream that can take it (reviews only to the review agent, W-556).
  const workerStream = new Map(Object.entries(cfg.supervisors || {}).filter(([, v]) => v?.worker).map(([l, v]) => [v.worker, l]));
  const wait = cfg.agentFallbackMs ?? FALLBACK_MS, nowMs = cfg.now ? Date.parse(cfg.now) : null;
  const offer = w => {
    if (TERMINAL.includes(w.phase) || liveJob(w) || w.streamPin || out.some(x => x.id === w.id && x.action)) return;
    const a = (w.assignments || []).find(x => x.status === 'queued' && workerStream.get(x.owner) === w.stream);
    const runner = a && works.find(o => o.id !== w.id && o.stream === w.stream && liveJob(o));
    if (!runner || !(nowMs - Date.parse(a.at || 0) >= wait)) return;
    const to = labels.find(l => l !== w.stream && !busy.has(l) && canTake(w, l, cfg.supervisors) && !(a.kind === 'review' && !takesReview(cfg, cfg.supervisors, l)) && !(w.model && isCodex(cfg.supervisors, l)));
    if (!to) return;
    busy.set(to, w.id);
    if (a.kind === 'review' && retune(w, to, 'review')) return;
    out.push({ id: w.id, action: 'offer', to, from: w.stream, assignmentId: a.id, version: a.version, kind: a.kind, evidence: a.evidence || null,
      reason: `${a.id} (${a.kind}) has waited since ${a.at} for ${a.owner}, and ${w.stream} is busy with ${runner.id}; ${to} is free` });
  };
  // A scout only takes capacity left after delivery, including a resume or an overdue offer (W-908).
  for (const scouting of [false, true]) {
    // Delivery can displace discovery; a second scout cannot take a worker already committed to scouting.
    if (scouting) for (const w of works) {
      const to = routeOf(w, labels);
      if (to && w.kind === 'scout' && !TERMINAL.includes(w.phase) && (isRunning(w) || active(told)(w)) && !busy.has(to)) busy.set(to, w.id);
    }
    const eligible = w => (w.kind === 'scout') === scouting;
    order.filter(w => eligible(w) && first(w)).forEach(place);
    parkedJobs.filter(eligible).forEach(resume);
    order.filter(w => eligible(w) && !first(w)).forEach(place);
    if (nowMs != null) works.filter(eligible).forEach(offer);
  }
  return out;
}

// Whether `stream` started a job after `since`, other than the ones `mine` names.
const startedSince = (works, stream, since, mine) => Object.values(works).some(w => w.stream === stream && (w.assignments || []).some(a => !mine(w, a) && (enteredAt(a, 'started') || '') > since));

/**
 * Whether a resume for `key` (W-n/R-n/vN) is still told to `stream` (W-811). One sent before the stream started another job
 * is stale: its supervisor took that job instead (W-643 R7, M-6577), so the parked job is told again once the stream is free.
 */
export function resumeTold(works, messages, key, stream) {
  const sent = Object.values(messages).filter(m => m.about?.resume === key).map(m => m.at).sort().at(-1);
  if (!sent) return false;
  const job = key.replace(/\/v\d+$/, '');
  return !startedSince(works, stream, sent, (w, a) => `${w.id}/${a.id}` === job);
}

/**
 * Request keys (W-n/R-n) a stream was told and still holds. A tell goes stale once the told stream starts another record's
 * job after it (W-643 R14): its supervisor passed, so the round goes back to the factory queue and is told again.
 */
export function toldRequests(works, messages) {
  const last = new Map();
  for (const m of Object.values(messages)) for (const k of [m.about?.requests].flat().filter(Boolean)) if (!(last.get(k)?.at >= m.at)) last.set(k, m);
  return new Set([...last].filter(([k, m]) => !startedSince(works, m.to, m.at, w => w.id === k.split('/')[0])).map(([k]) => k));
}
