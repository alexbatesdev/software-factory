// Live wake: types one line into the seat's pane when it is idle. Refuses to load in shadow mode, so a shadow run can't type.
import { resolveTarget } from '../core/notifier.mjs';
import { wakeText, holdForInput } from '../core/wake.mjs';
import { herdrRaw } from '../fleet/herdr.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

if (process.env.FACTORY_MODE === 'shadow') throw new Error('The herdr wake adapter is disabled in shadow mode.');

// herdr's agent list has no pane labels; seats are labels, so join the pane list.
async function agents() {
  const [{ agents }, { panes }] = await Promise.all([herdrRaw('agent', 'list'), herdrRaw('pane', 'list')]);
  if (!agents || !panes) return null;
  const label = new Map(panes.map(p => [p.pane_id, p.label]));
  return agents.map(a => ({ ...a, label: label.get(a.pane_id) || null }));
}

// W-798 (Alex 12-04): a seat Alex types in waits while his text sits unsent, up to a cap so a stuck box can't hold notices forever.
const heldSince = {};

/** Wake one seat if it can take a prompt now; a busy or missing seat is retried by the next tick. */
export async function wake(w) {
  const h = resolveTarget(await agents(), w.seat, w.agent);
  if (!h.ok) return { ok: false, reason: h.defer || h.reason };
  if (w.waitForInput) {
    const screen = await exec('herdr', ['pane', 'read', h.agent.pane_id, '--source', 'visible'], { timeout: 20000 }).then(r => r.stdout, () => '');
    heldSince[w.seat] ??= Date.now();
    if (holdForInput(screen, Date.now() - heldSince[w.seat])) return { ok: false, reason: `${w.seat} is holding unsent input` };
  }
  delete heldSince[w.seat];
  const r = await herdrRaw('agent', 'prompt', h.agent.pane_id, wakeText(w));
  return r?.type === 'agent_prompted' ? { ok: true, session: h.agent.agent_session?.value || null } : { ok: false, reason: `herdr did not confirm: ${JSON.stringify(r).slice(0, 200)}` };
}
