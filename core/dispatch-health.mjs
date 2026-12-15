const TWO_HOURS = 2 * 60 * 60000;
const GRACE_MS = 15 * 60000;

export function leadSlot(now) {
  const ms = Date.parse(now);
  if (!Number.isFinite(ms)) return null;
  return new Date(Math.floor((ms + 3600000) / TWO_HOURS) * TWO_HOURS - 3600000).toISOString();
}

export function dispatchHealth(previous = {}, { now, candidates, held = 0, available = true, allowAlert = true }) {
  const slot = leadSlot(now);
  if (!slot) return { watch: previous, alerts: [] };
  const next = new Date(Date.parse(slot) + TWO_HOURS).toISOString();
  if (!available) return { watch: { last: previous.last, next, available, waiting: {}, reported: previous.reported }, alerts: [] };
  const at = Date.parse(now);
  const waiting = Object.fromEntries(candidates.map(c => [c.key, previous.waiting?.[c.key] ?? at]));
  const reported = Object.fromEntries(Object.keys(waiting).filter(key => previous.reported?.[key]).map(key => [key, true]));
  let last = previous.last;
  let alerts = [];
  if (last?.slot !== slot) {
    const stalled = candidates.filter(c => at - waiting[c.key] >= GRACE_MS);
    last = { slot, at: now, eligible: candidates.length, held, stalled: stalled.map(({ work, to, reason }) => ({ work, to, reason })) };
    alerts = allowAlert ? stalled.filter(c => !reported[c.key]) : [];
    for (const c of alerts) reported[c.key] = true;
  }
  return { watch: { last, next, available, waiting, reported }, alerts };
}
