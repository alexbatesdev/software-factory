// W-874 (Alex 12-07): every support PR gets the week's support escalation dev as a reviewer. The repo's auto-assign
// workflow already requests @prod-access when a PR goes ready (GitHub picks one member, round robin), so the factory
// adds only the escalation dev, whom Alex sets each week on the dashboard. Pure.

const TZ = 'America/Denver';
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const validLogin = s => LOGIN.test(String(s || ''));

/** The Denver date (YYYY-MM-DD) of the Monday starting `now`'s week, and whether `now` is a weekday. */
export function weekOf(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(now)).map(x => [x.type, x.value]));
  const back = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday);
  const d = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - back));
  return { monday: d.toISOString().slice(0, 10), weekday: back < 5 };
}

/** The dev set for `now`'s week, or null: a setting from an earlier week is stale. */
export function currentDev(setting, now) {
  if (!setting?.login) return null;
  return weekOf(setting.at).monday === weekOf(now).monday ? setting.login : null;
}

/** The weekday question to Alex when this week's dev isn't set: once a week, keyed by the week's Monday. */
export function escalationAsk(state, now, enabled) {
  if (!enabled) return null;
  const { monday, weekday } = weekOf(now), item = `escalation-dev:${monday}`;
  if (!weekday || currentDev(state.escalationDev, now)) return null;
  if (Object.values(state.questions || {}).some(q => q.item === item)) return null;
  return { kind: 'ask', payload: { item, title: `Who is the support escalation dev for the week of ${monday}?`,
    options: [{ key: 'a', text: 'Name their GitHub login' }], recommend: 'a',
    why: 'The factory requests them as a reviewer on every support PR once it is marked ready (W-874); the prod-access reviewer comes from the repo\'s own auto-assign workflow.',
    recommendWhy: 'Set it with the Escalation button on the dashboard header; this question closes once it is set.',
    promptedBy: `No escalation dev is set for the week of ${monday}.`, wwbd: 'no passage applies: who is on support this week is a fact only Alex has' } };
}

/** This week's open question about the dev, to close once it's set. */
export const openEscalationAsk = (state, now) => Object.entries(state.questions || {})
  .find(([, q]) => q.item === `escalation-dev:${weekOf(now).monday}` && !['answered', 'superseded', 'closed'].includes(q.status))?.[0] || null;

/**
 * Support PRs to request this week's dev on: open, marked ready, not authored by the dev, and the dev neither requested,
 * reviewed, nor already asked by the factory for this record.
 * @param prs Map(work id → reviewState) for the support records' PRs @param isSupport (id) → bool
 */
export function escalationPlan(state, prs, { isSupport, now }) {
  const dev = currentDev(state.escalationDev, now);
  if (!dev) return [];
  const lc = s => String(s || '').toLowerCase(), seen = new Set();
  // Records sharing a PR (a hotfix and its follow-up) ask once for it.
  const asked = pr => Object.values(state.work).some(x => (x.escalationRequests || []).some(r => lc(r.login) === lc(dev) && r.pr === pr));
  return Object.values(state.work).flatMap(w => {
    const pr = prs.get(w.id);
    if (!pr || !isSupport(w.id) || !pr.open || pr.isDraft || lc(pr.author) === lc(dev)) return [];
    if ((pr.requested || []).some(x => lc(x) === lc(dev)) || (pr.reviews || []).some(r => lc(r.by) === lc(dev))) return [];
    if (seen.has(pr.url) || asked(pr.url)) return [];
    seen.add(pr.url);
    return [{ work: w.id, pr: pr.url, login: dev }];
  });
}
