import { PREFIX } from './notifier.mjs';
// Who to wake: seats with unacked messages they haven't been woken for, plus one reminder after remindMs. Pure.
/**
 * @param woken {seat: {at: ms, ids: [M-n], session}} from earlier wakes @param sessions {seat: agent session id now}
 * @returns [{seat, ids, reminder}]
 */
export function wakePlan(state, woken, nowMs, remindMs = 20 * 60000, sessions = {}) {
  const open = new Map();
  for (const m of Object.values(state.messages)) if (!m.ackedAt) open.set(m.to, [...(open.get(m.to) || []), m.id]);
  const out = [];
  for (const [seat, ids] of open) {
    const w = woken[seat];
    // A restarted seat (new session) never saw the earlier wake.
    const fresh = !w || ids.some(id => !w.ids.includes(id)) || !!(w.session && sessions[seat] && sessions[seat] !== w.session);
    if (fresh || nowMs - w.at >= remindMs && !w.reminded) out.push({ seat, ids, reminder: !fresh });
  }
  return out;
}

export const wakeText = ({ seat, ids, reminder }) =>
  `${PREFIX} ${seat}: ${ids.length} unread message(s) in your factory inbox${reminder ? ' (reminder)' : ''}. Read them with the factory inbox tool and ack each.`;

/** W-798: the text sitting unsent in a Claude pane's input box (between its two rules, after the ❯), or ''. Pure. */
export function unsentInput(screen) {
  const lines = String(screen).split('\n'), rules = lines.map((l, i) => /^\s*─{10,}/.test(l) ? i : -1).filter(i => i >= 0);
  if (rules.length < 2) return '';
  const [a, b] = rules.slice(-2);
  return lines.slice(a + 1, b).join('\n').replace(/^\s*[❯>]/, '').trim();
}

/** W-798: whether a wake waits for Alex's unsent text: yes while it is there, until it has waited maxMs. Pure. */
/** Seats whose wakes wait while Alex has unsent text in their box (W-798): the Main seats Alex talks to (`stays`) by default. */
export const waitsForInput = (config, seat) => (config.notify?.waitForInput ?? ['local-head', ...(config.factory?.seats || []).filter(s => s.stays).map(s => s.label)]).includes(seat);
export const holdForInput = (screen, waitedMs, maxMs = 15 * 60000) => !!unsentInput(screen) && waitedMs < maxMs;
