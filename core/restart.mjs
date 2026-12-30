// Alex 12-08: an agent queues a factory restart; the factory restarts itself at its next quiet moment.
import { streamBusy } from './recycle.mjs';

export const RESTART_KINDS = ['restart_request', 'restart_start', 'restart_failed', 'restart_done'];
const RETRY_MS = 10 * 60000;

// W-1232 (12-14): a restart queued at 16:38 never ran, since each stream took a new job as its last one finished.
export const RESTART_HOLD_MS = 3600000;
/**
 * A restart that has waited an hour holds new jobs on every stream for one more hour, so running jobs finish and quiet
 * comes; after that idle streams take work again (W-1394: one long job held stream 2 idle). [[stream, why]]. Pure.
 */
export const restartHolds = (request, streams, nowMs, age = request && nowMs - Date.parse(request.at)) => request && !request.startedAt && age >= RESTART_HOLD_MS && age < 2 * RESTART_HOLD_MS
  ? streams.map(s => [s, `the factory restart queued at ${request.at.slice(11, 16)}Z waits for running jobs to finish`]) : [];

export function foldRestart(state, { kind, payload }, observed) {
  // A request after the restart began may not be in it, so it starts the next one.
  const r = state.restartRequest?.startedAt && kind === 'restart_request' ? null : state.restartRequest;
  if (kind === 'restart_request') state.restartRequest = { at: r?.at || observed.now, by: [...new Set([...(r?.by || []), observed.by])], reasons: [...(r?.reasons || []), payload.reason || ''].filter(Boolean), startedAt: null };
  else if (kind === 'restart_start' && r) state.restartRequest = { ...r, startedAt: observed.now };
  else if (kind === 'restart_failed' && r) state.restartRequest = { ...r, startedAt: null, failed: { head: payload.head, why: payload.why, at: observed.now } };
  else if (kind === 'restart_done') state.restartRequest = null;
}

/**
 * Whether the queued restart can run now, and if not, what it waits on. Quiet means: nothing uncommitted in the repo,
 * no agent working, and no stream holding a started job.
 * @param agents [{label, status}] every seat and worker herdr reports
 * @param recycling {unitId: {step, failed?}} sandbox recycles under way
 */
export function restartGate({ request, agents, works, supervisors, gitClean, nowMs, head, recycling = {} }) {
  if (!request) return { go: false, waiting: [] };
  // The checks failed on this commit; a new push is the only thing that can change that.
  if (request.failed && request.failed.head === head) return { go: false, waiting: [`a fix: the restart checks failed on ${head} (${request.failed.why})`] };
  if (request.startedAt && nowMs - Date.parse(request.startedAt) < RETRY_MS) return { go: false, waiting: ['the restart already started'] };
  const waiting = [
    ...(gitClean ? [] : ['uncommitted changes in the factory repo']),
    ...agents.filter(a => a.status === 'working').map(a => `${a.label} is working`),
    ...supervisors.filter(s => streamBusy(works, s)).map(s => `${s} has a job running`),
    // W-1492: a restart mid-recycle kills it between the new sandbox and its baseline, leaving the worker toolless.
    ...Object.entries(recycling).filter(([, r]) => !r.failed).map(([unit, r]) => `${unit} is mid-recycle (${r.step})`),
  ];
  return { go: !waiting.length, waiting };
}

/** At boot: a request queued before this boot is carried out by it. */
export const restartCarried = (request, bootAt) => !!request && request.at <= bootAt;

/** At boot: mark the carried request done and tell each seat that queued it (not the dashboard or the factory itself). */
export function restartDoneCommands(request, { bootAt, version, seats }) {
  if (!restartCarried(request, bootAt)) return [];
  return [{ kind: 'restart_done', payload: { version } }, ...request.by.filter(b => seats.includes(b)).map(to => ({ kind: 'message', payload: { to, about: { restartDone: `${version}/${bootAt}` },
    text: `[software factory, automated, not Alex] The restart you queued is done: the factory runs ${version} since ${bootAt}. Verify what you were waiting for.` } }))];
}
