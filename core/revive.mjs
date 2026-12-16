// Bringing back a worker whose agent is gone (W-1283): three plain restarts, then its sandbox, then people. Never `sbx daemon restart`: it stops every sandbox.
import { timesEntered } from './work.mjs';

export const RESTART_TRIES = 3;

/** Jobs started on the stream since `sinceMs` and not finished: a sandbox that can't be read may hold their only copy. */
export const openJobsSince = (works, stream, sinceMs) => Object.values(works).filter(r => r.stream === stream).flatMap(r => (r.assignments || [])
  .filter(a => ['started', 'blocked'].includes(a.status) && timesEntered(a, 'started').some(t => Date.parse(t) >= sinceMs)).map(a => `${r.id} ${a.id}`));

/**
 * The remedy after `RESTART_TRIES` failed restarts: start the stopped sandbox, else replace it, else give up with the evidence.
 * @param host {boxState, warm, restart, recycle} @param keep why the sandbox must not be replaced, given when it was made: string | null
 * @returns {{ok, how: 'started' | 'replaced' | null, detail, tried: [string]}}
 */
export async function reviveWorker(worker, { host, keep, log }) {
  const box = worker.sandbox, tried = [], failed = detail => ({ ok: false, how: null, detail, tried });
  const attempt = async (what, run) => {
    const r = await run().catch(e => ({ ok: false, detail: e.stderr || e.message }));
    tried.push(`${what}: ${r.ok ? 'ok' : String(r.detail).trim().slice(0, 500)}`);
    return r;
  };
  const state = await host.boxState(box).catch(e => ({ error: e.message }));
  if (state?.error) return failed(`sbx ls failed, so the sandbox's state is unknown: ${state.error.slice(0, 300)}`);
  if (!state) return failed(`sbx ls doesn't list ${box}`);
  if (state.status === 'running') return failed(`${box} is running but its agent won't start; a running sandbox isn't replaced`);
  const started = await attempt(`sbx exec ${box} true (starts it)`, async () => { await host.warm(box); return { ok: true }; });
  if (started.ok) {
    const r = await attempt('restart the agent', () => host.restart(worker));
    return r.ok ? { ok: true, how: 'started', detail: r.detail, tried } : failed(`${box} starts, but its agent doesn't: ${r.detail}`);
  }
  const why = keep(Date.parse(state.createdAt) || 0);
  if (why) return failed(`${box} won't start, and it wasn't replaced: ${why}`);
  const r = await attempt(`sbx rm --force ${box}, then recreate it`, () => host.recycle(worker, log));
  return r.ok ? { ok: true, how: 'replaced', detail: r.detail, tried } : failed(`${box} won't start and couldn't be replaced`);
}

/** The one notice to the factory lead and the one question to Alex when nothing brought the worker back. */
export function reviveNotices({ worker, stream, lead, result, at }) {
  const ran = [`${RESTART_TRIES} agent restarts: no agent came up`, ...result.tried].join('; ');
  return [{ kind: 'message', payload: { to: lead, about: { workerDead: `${worker.sandbox}/${at}` }, text: `[software factory] ${worker.label} is down and the factory has stopped retrying: ${result.detail}. Sandbox ${worker.sandbox}. Tried: ${ran}. ${stream} gets no new work until its agent runs again; the factory notices that by itself.` } },
    { kind: 'ask', payload: { item: `worker-dead:${worker.sandbox}/${at}`, title: `${worker.label} is down and the factory can't bring it back. How should it be repaired?`,
      options: [{ key: 'a', text: 'Remove and recreate its sandbox by hand; anything unpushed in it is lost' }, { key: 'b', text: 'Restart the sbx daemon; this also stops every other worker' }, { key: 'c', text: 'Leave it down for now' }], recommend: 'a',
      why: `${result.detail}. Sandbox ${worker.sandbox}. Tried: ${ran}.`, promptedBy: `${worker.label} failed every restart and repair the factory is allowed to make (W-1283).`,
      wwbd: 'No passage settles losing a sandbox or stopping the other workers.' } }];
}
