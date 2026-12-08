// Alex 12-08: an agent queues a factory restart; the factory restarts itself at its next quiet moment.
import { streamBusy } from './recycle.mjs';

export const RESTART_KINDS = ['restart_request', 'restart_start', 'restart_done'];
const RETRY_MS = 10 * 60000;

export function foldRestart(state, { kind, payload }, observed) {
  // A request after the restart began may not be in it, so it starts the next one.
  const r = state.restartRequest?.startedAt && kind === 'restart_request' ? null : state.restartRequest;
  if (kind === 'restart_request') state.restartRequest = { at: r?.at || observed.now, by: [...new Set([...(r?.by || []), observed.by])], reasons: [...(r?.reasons || []), payload.reason || ''].filter(Boolean), startedAt: null };
  else if (kind === 'restart_start' && r) state.restartRequest = { ...r, startedAt: observed.now };
  else if (kind === 'restart_done') state.restartRequest = null;
}

/**
 * Whether the queued restart can run now, and if not, what it waits on. Quiet means: nothing uncommitted in the repo,
 * no agent working, and no stream holding a started job.
 * @param agents [{label, status}] every seat and worker herdr reports
 */
export function restartGate({ request, agents, works, supervisors, gitClean, nowMs }) {
  if (!request) return { go: false, waiting: [] };
  if (request.startedAt && nowMs - Date.parse(request.startedAt) < RETRY_MS) return { go: false, waiting: ['the restart already started'] };
  const waiting = [
    ...(gitClean ? [] : ['uncommitted changes in the factory repo']),
    ...agents.filter(a => a.status === 'working').map(a => `${a.label} is working`),
    ...supervisors.filter(s => streamBusy(works, s)).map(s => `${s} has a job running`),
  ];
  return { go: !waiting.length, waiting };
}

/** At boot: a request queued before this boot is carried out by it. */
export const restartCarried = (request, bootAt) => !!request && request.at <= bootAt;
