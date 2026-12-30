import { createHash } from 'node:crypto';
// Cycling a worker's host when its disk fills (Alex, 11-04: at 75%, between tasks). Pure: the host adapter does the cycling.
import { parked, TERMINAL, workIdOf, timesEntered } from './work.mjs';

/**
 * Which streams drain (take no new work) and which workers are ready to cycle now.
 * @param health {unitId: {diskPct}} from the host adapter; a unit with no reading is left alone
 * @param recycling {unitId: {step, failed?}} cycles under way or failed; their streams stay drained
 * @param supervisors configured stream labels: nothing else is touched (Mutation is Alex's own)
 * @param goneTwice unit ids whose last two health readings found no agent in the sandbox
 * @param hold {stream label: reason} streams whose sandbox is never replaced; a same-sandbox restart still runs
 * @param blocked stream labels whose last recycle preflight found work that would be lost
 * @param hardStop past this a running job is named for parking, so a long job can't fill the disk (W-550)
 * @returns {{drain: Map(stream label → reason), due: [{unit, to, worker, diskPct}], stop: Map(stream label → {work, assignment, diskPct})}}
 */
// A worker restarts fresh between jobs (~/Code/CLAUDE.md: recycle at every boundary) once its stream has been quiet this long.
const QUIET_MS = 180000;
/** W-824: jobs on the stream its supervisor parked waiting on a fresh worker session, as "W-n R-n" with when they parked. */
export const freshSessionWait = a => parked(a) && /\bfresh\b.*\bsession\b/i.test(a.waitingOn);
export const freshWaits = (works, stream) => Object.values(works).filter(r => r.stream === stream).flatMap(r => (r.assignments || [])
  .filter(freshSessionWait).map(a => ({ job: `${r.id} ${a.id}`, at: Date.parse(a.history?.at(-1)?.at || a.at || 0) })));
/** A job is started or blocked on the stream and not parked (a parked job's handoff is written; the stream is free). */
export const streamBusy = (works, stream) => Object.values(works).some(r => r.stream === stream && (r.assignments || []).some(a => ['started', 'blocked'].includes(a.status) && !parked(a)));
/** A worker whose pane fell back to its shell keeps its recorded sandbox, so its health is still read and its agent restarted (W-652). */
export const keepSandboxes = (units, known) => { for (const { worker } of units) if (worker && !worker.sandbox) { worker.down = true; worker.sandbox = known[worker.label] || null; } };
export function planRecycles({ units, health = {}, works, threshold = 0.75, hardStop = 0.9, recycling = {}, supervisors = [], sessions = {}, now = Date.now(), restartStale = false, hold = {}, goneTwice = new Set(), toolless = new Set(), failover = false, quotaHeld = false, blocked = new Set() }) {
  const drain = new Map(), due = [], stop = new Map();
  for (const u of units) {
    const to = u.supervisor?.label, h = health[u.id];
    if (!u.worker || !supervisors.includes(to)) continue;
    if (recycling[u.id]) { drain.set(to, recycling[u.id].failed ? `${u.worker.label} recycle failed: ${recycling[u.id].failed}` : `recycling ${u.worker.label} (${recycling[u.id].step})`); continue; }
    // W-1232: a stream switched to the other agent rebuilds its sandbox as that agent between jobs; in a failover at once,
    // since a quota-stopped job can't finish; never while it works, and the recycle preflight keeps unpushed work.
    if (u.worker.running && u.worker.running !== u.worker.agent && !hold[to] && u.worker.status !== 'working' && (failover || (!streamBusy(works, to) && ['idle', 'done'].includes(u.worker.status)))) {
      drain.set(to, `${u.worker.label} switches to ${u.worker.agent}`);
      due.push({ unit: u.id, to, worker: u.worker, why: `its stream now runs ${u.worker.agent}` });
      continue;
    }
    // No agent in the sandbox (an exit that finished after a restart gave up, W-240): start one, job or not.
    // Mid-job only when two readings in a row found no agent and herdr doesn't show it working: one missed reading isn't an exit (W-718: W-674 R3).
    // With no agent in the pane at all, two readings as well: `factory.mjs up` may be between its quit and its relaunch (W-652).
    if (restartStale && h && h.agentSince === null && u.worker.status !== 'working' && (goneTwice.has(u.id) || (!streamBusy(works, to) && u.worker.running !== null))) { due.push({ unit: u.id, to, worker: u.worker, restart: true, dead: true }); continue; }
    // A session with no factory tools (W-804) can't report: start a fresh one at the next gap.
    if (restartStale && toolless.has(u.id) && !streamBusy(works, to) && ['idle', 'done'].includes(u.worker.status)) { due.push({ unit: u.id, to, worker: u.worker, restart: true, toolless: true }); continue; }
    // W-824: a job parked on a fresh session gets one now, not after a quiet spell its own parks and new dispatches keep resetting.
    const fresh = freshWaits(works, to);
    if (restartStale && fresh.length && sessions[u.id] && sessions[u.id] < Math.max(...fresh.map(f => f.at)) && !streamBusy(works, to) && ['idle', 'done'].includes(u.worker.status)) { due.push({ unit: u.id, to, worker: u.worker, restart: true, resume: fresh.map(f => f.job) }); continue; }
    const stale = h?.depsStale?.length ? h.depsStale : null;
    if (!h || (h.diskPct < threshold && !stale)) {
      // Stale session: it finished a job (or someone wrote on its stream) after it started, and the stream is quiet now.
      const mine = Object.values(works).filter(r => r.stream === to);
      const last = Math.max(0, ...mine.flatMap(r => [...(r.assignments || []).flatMap(a => timesEntered(a, 'done').map(Date.parse)),
        ...(r.updates || []).filter(x => [to, u.worker.label].includes(x.by)).map(x => Date.parse(x.at))]));
      // W-879: a session older than the stream's last finished job takes no new job, so the next one never waits on an idle timer.
      const lastDone = Math.max(0, ...mine.flatMap(r => (r.assignments || []).flatMap(a => timesEntered(a, 'done').map(Date.parse))));
      if (restartStale && sessions[u.id] && sessions[u.id] < lastDone && !streamBusy(works, to)) drain.set(to, `${u.worker.label} finished its last job in this session: a fresh session first`);
      if (restartStale && sessions[u.id] && sessions[u.id] < last && now - last >= QUIET_MS && !streamBusy(works, to) && ['idle', 'done'].includes(u.worker.status))
        due.push({ unit: u.id, to, worker: u.worker, restart: true });
      continue;
    }
    // A held stream's sandbox isn't replaced (config recycle.hold, W-690: a fresh sbx create fails until the downgrade).
    if (hold[to]) continue;
    // W-834: a shared node_modules behind a worktree's lockfile can't run specs; a fresh sandbox installs per worktree.
    const why = h.diskPct >= threshold ? `disk at ${Math.round(h.diskPct * 100)}%` : `shared node_modules is behind the lockfile of ${stale.join(', ')}`;
    // W-1366: a recycle blocked by work that must be kept has no end point, so below the hard stop the stream keeps working.
    if (!(blocked.has(to) && !stale && h.diskPct < hardStop)) drain.set(to, `${u.worker.label} ${why}: recycled after its running job`);
    if (h.diskPct >= hardStop) for (const r of Object.values(works).filter(r => r.stream === to))
      for (const a of (r.assignments || []).filter(a => ['started', 'blocked'].includes(a.status) && !parked(a))) stop.set(to, { work: r.id, assignment: a.id, diskPct: h.diskPct });
    // Between tasks: nothing running on the stream (a parked job's handoff is written, W-538), and the worker's agent has stopped.
    if (!streamBusy(works, to) && ['idle', 'done'].includes(u.worker.status)) due.push({ unit: u.id, to, worker: u.worker, diskPct: h.diskPct, why });
  }
  // W-1232: both providers out of quota: nothing restarts, since any start would land on a stopped provider.
  return { drain, due: quotaHeld ? [] : due, stop };
}

/**
 * Sandbox workers whose agent session never made the factory MCP handshake (W-804: Codex relaunched while the factory's loop
 * was stalled starts with no factory tools and never retries). Only sessions begun after `since` (this factory's boot) are judged.
 * @param inits {sandbox name: epoch ms of its last MCP initialize} @returns [{unit, session}] session: minute the agent started
 */
export const toollessWorkers = ({ units, health, inits, since, now, graceMs = 300000 }) => units.filter(u => {
  const at = health[u.id]?.agentSince, box = u.worker?.sandbox;
  // agentSince comes from the agent's elapsed seconds, so a handshake a little before it still counts.
  return box && at && at >= since && now - at >= graceMs && !((inits[box] || 0) >= at - 60000);
}).map(u => ({ unit: u.id, session: Math.round(health[u.id].agentSince / 60000) }));

/** What blocks a recycle, as a dedupe key: a new blocker at the same count is told again (W-543). */
export const blockKey = (sandbox, problems) => `${sandbox}/${createHash('sha1').update(problems.map(p => `${p.path}: ${p.problem}`).sort().join('\n')).digest('hex').slice(0, 12)}`;

/** A worktree named for a finished record holds nothing a later job needs (W-493): it goes with the sandbox, and is named. */
export const releaseFinished = (found, works) => found.map(p => {
  const w = works[workIdOf(p.path.split('/').at(-1))];
  return p.blocking && w && TERMINAL.includes(w.phase) ? { ...p, problem: `${p.problem}, and ${w.id} is ${w.phase}`, blocking: false } : p;
});

/** A disk reading worth a log line (W-552): the first, a move of 5+ points since the last logged one, or a threshold crossed. */
export function diskNote(label, logged, pct, thresholds) {
  if (pct == null) return null;
  const P = x => `${Math.round(x * 100)}%`;
  if (logged == null) return `disk ${label}: ${P(pct)}`;
  const crossed = thresholds.filter(t => (logged < t) !== (pct < t));
  if (!crossed.length && Math.abs(pct - logged) < 0.05) return null;
  return `disk ${label}: ${P(pct)} (was ${P(logged)})${crossed.length ? `, crossed ${crossed.map(P).join(' and ')}` : ''}`;
}

/** The last line of an `sbx exec` failure, the guest's own words ("guest is not running anything; ..."). */
export const execDetail = msg => String(msg || '').split('\n').map(l => l.trim()).filter(Boolean).at(-1) || 'no output';
/**
 * Workers whose sandbox hasn't answered a health check for `afterMs` (W-703: a hung guest at load 43 looked running).
 * @param failing {unitId: {since (ms), detail}} the first failure of each unbroken run of failed checks
 * @returns [{unit, since, mins, detail}]
 */
export const hungWorkers = (failing, now, afterMs = 600000) => Object.entries(failing)
  .filter(([, f]) => now - f.since >= afterMs).map(([unit, f]) => ({ unit, since: f.since, mins: Math.round((now - f.since) / 60000), detail: f.detail }));
