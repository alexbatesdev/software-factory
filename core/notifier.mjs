import { TERMINAL as TERMINAL_PHASES, REVIEWING, queueOrder, workIdOf, enteredAt, parked } from './work.mjs';
// Automatic request pickup: decide which board requests each stream supervisor should hear about, and when.
// Pure functions; the server persists notification records and owns the transport.

export const PREFIX = '[software factory, automated, not Alex]';
const TERMINAL = TERMINAL_PHASES;

/** Where a record's requests and answers go: its stream, and nothing else. */
export function routeOf(w, supervisors) {
  return w.stream && supervisors.includes(w.stream) ? w.stream : null;
}

/**
 * The stream to record for a record that has none: its latest assignment owner that is a supervisor, else its
 * owner or implementer. Used once per record (server `ensureStream`); reviewer panes are never a stream.
 */
export function inferStream(w, supervisors) {
  const owners = [...(w.assignments || [])].reverse().map(a => a.owner);
  return [...owners, w.owner, w.implementer].find(l => l && supervisors.includes(l)) || null;
}



/**
 * Find the one agent of `kind` (the seat's agent, see fleet agentOf) whose pane carries the seat's label.
 * Returns {ok, agent} when it may be prompted now, {defer} when it exists but must not be typed into,
 * or {reason} when there is no single such agent.
 */
export function resolveTarget(agents, label, kind = 'claude') {
  // herdr can answer with an empty body while it starts; the next tick retries.
  if (!agents) return { defer: `${label} is unknown: herdr returned no agent list` };
  const found = agents.filter(x => x.label === label);
  if (!found.length) return { reason: `"${label}" is not running in herdr.` };
  if (found.length > 1) return { reason: `Several panes are labelled "${label}"; rename one.` };
  const a = found[0];
  if (a.agent !== kind) return { reason: `"${label}" is not a ${kind} agent.` };
  // A blocked agent is parked at a dialog; typing into it could answer the dialog.
  if (!['idle', 'done'].includes(a.agent_status)) return { agent: a, defer: `${label} is ${a.agent_status || 'unknown'}` };
  if (a.interactive_ready === false) return { agent: a, defer: `${label} is not interactive-ready` };
  return { ok: true, agent: a };
}

/** The request still matches the record's phase and head (unacked, not stale). */
export function currentRequest(w, r) { return current(w, r); }
function current(w, r) {
  if (r.ack || TERMINAL.includes(w.phase)) return false;
  switch (r.type) {
    case 'dispatch': return w.phase === 'queued';
    case 'review': return REVIEWING.includes(w.phase) && r.head === w.head;
    case 'fixes': return w.phase === 'fixes' && r.head === w.head;
    case 'pause': case 'resume': case 'cancel': return true;
    default: return false;
  }
}

/** Unacked requests that still match the item's phase and head. Stale and legacy requests are skipped, never revived. */
export function eligibleRequests(works, cutoff = null, supervisors = []) {
  const out = [];
  for (const w of Object.values(works)) for (const r of w.requests || []) {
    // Requests from before the notifier was first switched on are legacy: shown on the board, never sent.
    if (cutoff && r.at && r.at < cutoff) continue;
    if (current(w, r)) out.push({ key: `${w.id}/${r.id}`, work: w.id, request: r.id, type: r.type, title: w.title, synthetic: !!w.synthetic, to: routeOf(w, supervisors) });
  }
  return out;
}

/**
 * Worker stops: a stream's worker went from working to done/idle (and stayed there past graceMs) while one of the
 * stream's records has a started work assignment. sbx workers can't report, so the board wakes their supervisor.
 * @param watch per-unit {armed, stoppedAt}; `working` arms it, a notice disarms it, blocked/unknown leave it alone
 * @returns {{watch, due: [{unit, to, work, assignment, worker, workerRef, stoppedAt}]}}
 */
const startedAt = a => enteredAt(a, 'started') || a.at || '';
/**
 * The assignment a stream's worker is on: its most recently started work assignment, or an internal review it runs itself
 * (reviews in a reviewer pane aren't the worker's). [record, assignment] or undefined.
 */
export function workerJob(u, works) {
  const to = u.supervisor?.label;
  return Object.values(works).flatMap(r => r.stream === to ? (r.assignments || []).filter(a => (a.kind !== 'review' || a.owner === u.worker?.label) && a.status === 'started').map(a => [r, a]) : [])
    .sort(([, a], [, b]) => startedAt(a).localeCompare(startedAt(b))).at(-1);
}

// A host stream has no paired worker (W-295) and may run several at once, one per tab (W-357, W-487): each agent its
// started jobs name as owner, and each other agent in the supervisor's own workspace (W-362), is watched on its own.
const hostWorkers = (u, works, others) => {
  const named = others.filter(a => Object.values(works).some(r => r.stream === u.supervisor?.label && (r.assignments || []).some(x => ['started', 'blocked'].includes(x.status) && x.owner === a.label)));
  const near = others.filter(a => u.supervisor?.workspace && a.workspace === u.supervisor.workspace && a.label !== u.supervisor.label);
  return [...new Set([...named, ...near])];
};
// The job a host worker is on: the one naming it as owner, else the record its pane label carries (w376-… is W-376),
// else the stream's only started job. Several left: none is guessed, and the notice lists them.
function hostJob(u, works, label) {
  const to = u.supervisor?.label;
  const jobs = Object.values(works).flatMap(r => r.stream === to ? (r.assignments || []).filter(a => a.status === 'started' && (a.kind !== 'review' || a.owner === label)).map(a => [r, a]) : []);
  const n = workIdOf(label);
  const pick = jobs.filter(([, a]) => a.owner === label);
  const byLabel = pick.length ? pick : jobs.filter(([r]) => n && r.id === n);
  // W-1016: a host worker can clear its dialog and finish a job its supervisor parked; only its own job counts.
  const parked = Object.values(works).flatMap(r => r.stream === to ? (r.assignments || []).filter(a => a.status === 'blocked' && a.owner === label).map(a => [r, a]) : []);
  if (!pick.length && parked.length === 1) return Object.assign(parked[0], { parkedAt: enteredAt(parked[0][1], 'blocked') || parked[0][1].at || '?' });
  // W-780: a worker tied to its own record (by label or an owned job) whose job is closed stopped on nothing: never another record's job.
  const tied = Object.values(works).some(r => (n && r.id === n) || (r.assignments || []).some(a => a.owner === label));
  if (!byLabel.length && tied) return null;
  return byLabel.length === 1 ? byLabel[0] : jobs.length === 1 ? jobs[0] : jobs.length ? { several: jobs } : null;
}

// W-849: a worker idle since before its job started (its supervisor cleared it to brief the job) gets graceMs from the start.
function watchStop(next, key, st, job, now, graceMs) {
  if (job?.parkedAt) return watchParkedStop(next, key, st, Date.parse(job.parkedAt) || 0, now, graceMs);
  const hasJob = !!job, since = Date.parse((job && !job.several && startedAt(job[1])) || '') || 0;
  // A worker first seen with a started job is armed: the watch is in memory, and a restart must not swallow a stop.
  const w = next[key] || { armed: hasJob, stoppedAt: null };
  if (st === 'working') { next[key] = { armed: true, stoppedAt: null }; return null; }
  if (!['done', 'idle'].includes(st)) { next[key] = { ...w, stoppedAt: null }; return null; }
  const stoppedAt = w.stoppedAt ?? now;
  next[key] = { ...w, stoppedAt };
  if (!w.armed || now - Math.max(stoppedAt, since) < graceMs || !hasJob) return null;
  next[key] = { armed: false, stoppedAt };
  return stoppedAt;
}

// A parked job's worker counts only once seen working graceMs after the park: stopping as it is parked is expected.
function watchParkedStop(next, key, st, parkedAt, now, graceMs) {
  const w = next[key]?.parkedAt === parkedAt ? next[key] : { armed: false, stoppedAt: null, parkedAt };
  if (st === 'working') { next[key] = { ...w, armed: w.armed || now - parkedAt >= graceMs, stoppedAt: null }; return null; }
  if (!['done', 'idle'].includes(st)) { next[key] = { ...w, stoppedAt: null }; return null; }
  const stoppedAt = w.stoppedAt ?? now;
  next[key] = { ...w, stoppedAt };
  if (!w.armed || now - stoppedAt < graceMs) return null;
  next[key] = { ...w, armed: false, stoppedAt };
  return stoppedAt;
}

export function planWorkerStops({ units, works, watch = {}, now, graceMs = 60000, supervisors, others = [] }) {
  const next = { ...watch }, due = [];
  for (const u of units) {
    const to = u.supervisor?.label;
    if (!supervisors.includes(to)) continue;
    if (u.worker) {
      const job = workerJob(u, works), stoppedAt = watchStop(next, u.id, u.worker.status, job, now, graceMs);
      if (stoppedAt !== null) due.push({ unit: u.id, to, work: job[0].id, assignment: job[1].id, version: job[1].version, worker: u.worker.label, workerRef: u.worker.ref, stoppedAt });
      continue;
    }
    for (const a of hostWorkers(u, works, others)) {
      const job = hostJob(u, works, a.label), stoppedAt = watchStop(next, `${u.id}/${a.label}`, a.status, job, now, graceMs);
      if (stoppedAt === null) continue;
      if (job.several) due.push({ unit: u.id, to, work: job.several[0][0].id, assignment: job.several.map(([r, x]) => `${r.id} ${x.id}`).join(' or '), worker: a.label, workerRef: a.ref, stoppedAt, unsure: true });
      else due.push({ unit: u.id, to, work: job[0].id, assignment: job[1].id, version: job[1].version, worker: a.label, workerRef: a.ref, stoppedAt, ...(job.parkedAt && { parked: true }) });
    }
  }
  return { watch: next, due };
}

// W-1384: a worker pane whose every job is over is closed by the supervisor that opened it, once its handoff is recorded.
export function finishedPanes({ works, supervisors, others = [] }) {
  const due = [];
  for (const a of others) {
    if (!['idle', 'done'].includes(a.status) || a.workspace === 'Terminals') continue;
    const jobs = Object.values(works).flatMap(r => (r.assignments || []).filter(x => x.owner === a.label).map(x => [r, x]));
    if (!jobs.length || jobs.some(([, x]) => !['done', 'cancelled', 'superseded'].includes(x.status))) continue;
    const [r, x] = jobs.sort(([, p], [, q]) => (p.at || '').localeCompare(q.at || '')).at(-1);
    if (supervisors.includes(r.stream)) due.push({ to: r.stream, work: r.id, assignment: x.id, status: x.status, worker: a.label, key: `${a.label}/${a.session || a.ref}` });
  }
  return due;
}

/**
 * A worker blocked (parked at a dialog) for graceMs while its stream has a started job: due once per blocked episode.
 * @param watch {unit id: {since, told}}; a status other than blocked ends the episode.
 */
// W-995: a dialog the agent unblocker was already alerted to is its to handle; the supervisor hears nothing extra.
export function planBlockedWorkers({ units, works, watch = {}, now, graceMs = 300000, supervisors, alerted = new Set() }) {
  const next = {}, due = [];
  for (const u of units) {
    const to = u.supervisor?.label;
    if (u.worker?.status !== 'blocked' || !supervisors.includes(to)) continue;
    const w = next[u.id] = { since: watch[u.id]?.since ?? now, told: !!watch[u.id]?.told };
    const job = workerJob(u, works);
    if (w.told || now - w.since < graceMs || !job || alerted.has(u.worker.ref)) continue;
    w.told = true;
    due.push({ to, work: job[0].id, worker: u.worker.label, since: w.since });
  }
  return { watch: next, due };
}

// A stream whose supervisor and worker have both stopped, with nothing started and an assignment queued on it,
// wakes the supervisor once per assignment: the board sends no other start notice for work queued behind a busy stream.
const stopped = a => !a || ['done', 'idle'].includes(a.status);
/** What keeps a stream from starting its next queued assignment, as a phrase, or null when it's free. */
export function streamHold(u, works) {
  const to = u.supervisor?.label;
  // Work blocked on a person doesn't hold the stream (Alex: keep workers on unblocked work while a part waits); nor does a scout.
  const started = Object.values(works).flatMap(r => r.stream === to && r.kind !== 'scout' ? (r.assignments || []).filter(a => a.status === 'started').map(a => `${r.id} ${a.id}`) : [])[0];
  if (started) return `behind ${started} (started)`;
  const login = [u.supervisor, u.worker].find(a => a?.loginNeeded);
  if (login) return `${login.label} needs a login`;
  const busy = [u.supervisor, u.worker].find(a => !stopped(a));
  return busy ? `${busy.label} is ${busy.status}` : null;
}

export const roundMatchesAssignment = (a, id, type) => a.id === id
  && (!type || a.kind === type || (type === 'dispatch' && ['implementation', 'discovery'].includes(a.kind)));
// W-651, W-791: review and fixes rounds count only while they still match the current phase and head.
const ackedUnstarted = (r, q) => ['dispatch', 'review', 'fixes'].includes(q.type) && q.ack?.outcome === 'received'
  && (q.type === 'dispatch' || (REVIEWING.includes(r.phase) && q.type === 'review' && q.head === r.head) || (q.type === 'fixes' && r.phase === 'fixes' && q.head === r.head))
  && !(r.assignments || []).some(a => roundMatchesAssignment(a, q.id, q.type) ? ['cancelled', 'blocked'].includes(a.status) || (a.at || '') >= (q.at || '')
    : a.status !== 'cancelled' && (a.at || '') >= (q.at || ''));

/** W-791: the rounds on a stream nobody has started: queued assignments, requests acked but unbriefed, and current unacked requests. */
export function openRounds(works, to) {
  return Object.values(works).filter(r => r.stream === to && !TERMINAL_PHASES.includes(r.phase)).flatMap(r => [
    ...(r.assignments || []).filter(a => a.status === 'queued').map(a => `${r.id} ${a.id} (${a.kind || 'work'}, queued)`),
    // Only a failover restarts a supervisor mid-job (W-1232): its started round goes on from the handoff.
    ...(r.assignments || []).filter(a => ['started', 'blocked'].includes(a.status) && !parked(a)).map(a => `${r.id} ${a.id} (${a.kind || 'work'}, ${a.status} before the restart: resume it from its handoff)`),
    ...(r.requests || []).filter(q => ackedUnstarted(r, q)).map(q => `${r.id} ${q.id} (${q.type}, acked, never started)`),
    ...(r.requests || []).filter(q => ['dispatch', 'review', 'fixes'].includes(q.type) && current(r, q)).map(q => `${r.id} ${q.id} (${q.type}, not acked)`),
  ]);
}

export function queuedForStream(works, to) {
  const mine = Object.values(works).filter(r => r.stream === to && !TERMINAL_PHASES.includes(r.phase));
  const queued = mine.flatMap(r => (r.assignments || []).filter(a => a.status === 'queued')
    .map(a => [r, { to, work: r.id, assignment: a.id, kind: a.kind, key: `${r.id}/${a.id}/v${a.version ?? 1}` }]));
  // W-651: a dispatch acked `received` with no assignment recorded since is a job nobody briefed.
  const acked = mine.flatMap(r => (r.requests || []).filter(q => ackedUnstarted(r, q))
    .map(q => [r, { to, work: r.id, assignment: q.id, kind: q.type, acked: true, key: `${r.id}/${q.id}/acked` }]));
  // W-786: a dispatch nobody acked (typed into a pane at a dialog) is sent once more when the stream is idle.
  const unacked = mine.filter(r => r.phase === 'queued').flatMap(r => (r.requests || []).filter(q => q.type === 'dispatch' && !q.ack)
    .map(q => [r, { to, work: r.id, assignment: q.id, kind: 'dispatch', unacked: true, key: `${r.id}/${q.id}/unacked` }]));
  return [...queued, ...acked, ...unacked].sort(([r1], [r2]) => queueOrder(r1, r2)).map(([, d]) => d);
}

export function planIdleQueues({ units, works, watch = {}, sent = {}, now, graceMs = 300000, supervisors }) {
  const next = {}, due = [], waiting = [];
  for (const u of units) {
    const to = u.supervisor?.label;
    if (!supervisors.includes(to) || streamHold(u, works)) continue;
    const candidates = queuedForStream(works, to);
    waiting.push(...candidates);
    const q = candidates.find(d => !sent[d.key]);
    if (!q) continue;
    next[u.id] = watch[u.id] ?? now;
    if (now - next[u.id] >= graceMs) due.push(q);
  }
  return { watch: next, due, waiting };
}

export function notifiedReviewHeads(waiting, sent) {
  const heads = new Map();
  for (const d of waiting) if (!heads.has(d.to)) heads.set(d.to, d);
  return [...heads.values()].filter(d => d.kind === 'review' && sent[d.key]);
}

// Phases where a record waits on Alex or on intake, not on the seat that owns it.
const NOT_THE_OWNERS_MOVE = ['intake', 'proposed', 'clarification', 'ready_for_human', 'awaiting_human_approval'];

/**
 * Keep seats working (Alex, 11-05): a seat idle past graceMs that owns open records it can move is told its next one,
 * and told again every repeatMs until it is working. Streams have their own check (planIdleQueues).
 * @param seats [{label, status}] @param watch {label: {since, last}} @returns {{watch, due: [{to, work, title, count}]}}
 */
export function planIdleOwners({ seats, works, watch = {}, now, graceMs = 600000, repeatMs = 1800000 }) {
  const next = {}, due = [];
  for (const s of seats) {
    if (!['idle', 'done'].includes(s.status)) continue;
    const open = Object.values(works).filter(w => w.stream === s.label && !TERMINAL.includes(w.phase) && !NOT_THE_OWNERS_MOVE.includes(w.phase) && !w.waitingOn && !w.paused).sort(queueOrder);
    if (!open.length) continue;
    const w = next[s.label] = { since: watch[s.label]?.since ?? now, last: watch[s.label]?.last ?? null };
    if (now - w.since >= graceMs && (w.last == null || now - w.last >= repeatMs)) { w.last = now; due.push({ to: s.label, work: open[0].id, title: open[0].title, count: open.length }); }
  }
  return { watch: next, due };
}

/** W-814 (Alex 12-04): restart asks are batched. The weekday windows, in Denver time, when every pending commit is asked for at once. */
const RESTART_WINDOWS = [12, 17], RESTART_TZ = 'America/Denver', WINDOW_MS = 3600000;
/** The window open at `now`, as a key (YYYY-MM-DD@H), or null: weekdays only, for an hour from each window's start. */
export function restartWindow(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: RESTART_TZ, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(now)).map(x => [x.type, x.value]));
  if (['Sat', 'Sun'].includes(p.weekday)) return null;
  const mins = Number(p.hour) * 60 + Number(p.minute), h = RESTART_WINDOWS.find(w => mins >= w * 60 && mins < w * 60 + WINDOW_MS / 60000);
  return h == null ? null : `${p.year}-${p.month}-${p.day}@${h}`;
}

/**
 * Commits on the factory's own repo newer than the running server, as one note to local-head. An urgent commit (a `Restart: urgent`
 * trailer: it stops wrong work being dispatched, a customer-visible mistake or a stuck stream) is told once it settles; the rest wait
 * for the next restart window (W-814), and each note lists everything pending.
 */
export function serverBehindNote({ boot, commits, messages, now, graceMs = 600000 }) {
  const head = commits[0];
  if (!boot || !head || now - head.at < graceMs) return null;
  const told = Object.values(messages).map(m => m.about || {});
  const urgent = commits.find(c => c.urgent && !told.some(a => a.serverBehind === c.sha || a.urgentSeen?.includes(c.sha)));
  const window = restartWindow(now);
  if (!urgent && (!window || told.some(a => a.restartWindow === window || a.serverBehind === head.sha))) return null;
  const list = commits.slice(0, 5).map(c => `${c.sha}${c.urgent ? ' (urgent)' : ''} ${c.subject}`).join('; ') + (commits.length > 5 ? `; and ${commits.length - 5} more` : '');
  const why = urgent ? `${urgent.sha} is urgent, so ask now` : `This is the ${window.split('@')[1]}:00 restart window`;
  return { to: 'local-head', about: { serverBehind: head.sha, urgentSeen: commits.filter(c => c.urgent).map(c => c.sha), ...(window && !urgent ? { restartWindow: window } : {}) },
    restart: { reason: `${why} (W-814): ${list}` },
    text: `${PREFIX} The factory server is running ${boot}, but its repo has ${commits.length} newer commit(s) that aren't live until the server restarts: ${list}. ${why} (W-814), so the factory queued a restart and runs it at its next quiet moment; nothing to do unless it stays queued.` };
}
