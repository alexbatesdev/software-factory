// W-995 (Alex 12-09): the blocked-worker watcher, absorbed from ~/Code/scripts/herdr-blocked-alert.py and dot_blockers.py.
// One episode per dialog: a pane blocked at a prompt opens one, the unblocker hears it once, and the episode ends when herdr
// stops showing that pane blocked. Pure; bin/live.mjs reads herdr, prompts the unblocker and keeps the episodes.
import { randomUUID } from 'node:crypto';

export const ALERT_PREFIX = '[herdr-blocked-alert, automated, not Alex]';

/**
 * Close the episodes herdr no longer shows blocked, open one for each newly blocked agent pane.
 * @param episodes {id: {pane, label, terminal, session, status, notification, at, resolution?}} (returned anew, never mutated)
 * @param agents fleet agents ({ref, label, status, terminal, session, agent})
 */
export function reconcile(episodes, agents, { unblocker, now, newId = () => `block-${randomUUID().replace(/-/g, '')}` }) {
  const next = structuredClone(episodes), byRef = new Map(agents.map(a => [a.ref, a]));
  for (const e of Object.values(next).filter(e => e.status === 'active')) {
    const a = byRef.get(e.pane);
    const reason = !a ? 'source pane closed'
      : a.terminal && e.terminal && a.terminal !== e.terminal ? 'source terminal replaced'
      : a.session && e.session && a.session !== e.session ? 'source agent session replaced'
      : a.status === 'blocked' && a.dialog === false ? 'no dialog on screen'
      : a.status === 'blocked' && a.screen && e.screen && a.screen !== e.screen ? 'a different dialog'
      : ['idle', 'done', 'working'].includes(a.status) ? 'herdr no longer observes blocked; not proof of approval or task completion' : null;
    if (reason) Object.assign(e, { status: 'superseded', resolution: reason, endedAt: now });
  }
  // Pane, terminal and dialog text are the identity: a session id herdr learns later keeps the same episode.
  // W-1049: blocked with no dialog visible is no episode; an unread screen (dialog unknown) still opens one.
  for (const a of agents.filter(a => a.status === 'blocked' && a.dialog !== false && a.agent && a.label !== unblocker)) {
    if (Object.values(next).some(e => e.status === 'active' && e.pane === a.ref && (!a.terminal || !e.terminal || e.terminal === a.terminal))) continue;
    next[newId()] = { pane: a.ref, label: a.label, terminal: a.terminal || null, session: a.session || null, screen: a.screen || null, status: 'active', notification: 'pending', at: now };
  }
  return next;
}

/** How often the blocked-only poll runs (config poll.blockedMs; W-1281): 5 s unless set, and never under 1 s. */
export const blockedPollMs = config => { const ms = Number(config.poll?.blockedMs ?? 5000); return Number.isFinite(ms) ? Math.max(1000, ms) : 5000; };

/** One alert naming every active episode still pending, oldest first, while the unblocker can take a prompt (W-1281). One line: it is typed into a pane. */
export function nextAlert(episodes, unblockerAgent) {
  if (!unblockerAgent || !['idle', 'done'].includes(unblockerAgent.status)) return null;
  const due = Object.entries(episodes).filter(([, e]) => e.status === 'active' && e.notification === 'pending').sort(([, a], [, b]) => a.at.localeCompare(b.at));
  if (!due.length) return null;
  const many = due.length > 1, panes = due.map(([id, e]) => { const run = e.session || e.terminal || 'unknown'; return `episode=${id} pane=${e.pane} label="${e.label}" source_session=${run} source_run=${run}`; });
  return { ids: due.map(([id]) => id), text: `${ALERT_PREFIX} BLOCKED ${many ? `${due.length} panes: ` : ''}${panes.join('; ')}. Inspect the current visible dialog ${many ? 'in each pane ' : ''}under your unchanged approval rules (~/Code/CLAUDE.md, Agent unblocker). This alert is not approval.` };
}

/** After a factory restart, an alert caught mid-send may have been typed: never resend it blind. */
export const afterRestart = episodes => Object.fromEntries(Object.entries(episodes).map(([id, e]) => [id, e.notification === 'submitting' ? { ...e, notification: 'uncertain', detail: 'The factory restarted during submission; inspect before retry.' } : e]));

/** Ended episodes older than a week are dropped, so the cache stays small. */
export const prune = (episodes, nowMs) => Object.fromEntries(Object.entries(episodes).filter(([, e]) => e.status === 'active' || nowMs - Date.parse(e.endedAt || e.at) < 7 * 86400000));

/** Panes whose current dialog the unblocker has already been told about: the factory's own 5-minute notice skips them. */
export const alertedPanes = episodes => new Set(Object.values(episodes || {}).filter(e => e.status === 'active' && e.notification === 'notified').map(e => e.pane));
