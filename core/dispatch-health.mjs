import { dispatchPastQuestions, ignoresDispatch } from './dispatch.mjs';
import { freshSessionWait } from './recycle.mjs';
import { roundMatchesAssignment } from './notifier.mjs';
import { parked, queueOrder, TERMINAL } from './work.mjs';

const TWO_HOURS = 2 * 60 * 60000;
const GRACE_MS = 15 * 60000;

export function dispatchCandidates(works, dispatch, ready, waiting) {
  const slots = new Map(dispatch.plan.filter(p => p.action && ready.has(p.to)).map(p => [p.to, p]));
  const heads = new Map();
  const isBlocked = (work, id, type) => work?.assignments?.some(a => parked(a) && (!id || roundMatchesAssignment(a, id, type)));
  const freshReviewStreams = new Set(Object.values(works).filter(w => !TERMINAL.includes(w.phase)
    && w.assignments?.some(a => a.kind === 'review' && freshSessionWait(a) && !dispatch.cleared?.has(`${w.id}/${a.id}`))).map(w => w.stream));
  for (const d of [...waiting].sort((a, b) => queueOrder(works[a.work], works[b.work]))) {
    const work = works[d.work];
    const request = work.requests?.find(r => r.id === d.assignment);
    const review = d.kind === 'review';
    const reserved = dispatch.reviewHeads?.get(d.to);
    if (!ready.has(d.to) || heads.has(d.to) || dispatch.heldWorks.has(d.work) || isBlocked(work, d.assignment, (d.acked || d.unacked || d.request) ? d.kind : null)
      || (reserved && reserved.key !== d.key)
      || (review && !dispatch.reviewStreams.has(d.to)) || (dispatch.questionWorks?.has(d.work) && !review && !dispatchPastQuestions(request))
      || ignoresDispatch(dispatch, work, ['review', 'fixes'].includes(d.kind))) continue;
    heads.set(d.to, d);
  }
  const candidates = [];
  let held = 0;
  for (const to of ready) {
    const p = slots.get(to), head = heads.get(to);
    if (freshReviewStreams.has(to) || p?.action === 'retune' || (dispatch.reviewHeads?.has(to) && !head)) { held++; continue; }
    if (p?.action === 'resume') {
      const a = works[p.id]?.assignments?.find(a => a.id === p.assignmentId);
      if (a?.kind === 'review' && dispatch.needsReviewTune?.(to, p.id)) held++;
      else candidates.push({ key: `${to}/${p.id}/${p.assignmentId}/v${p.version ?? 1}`, work: p.id, to, reason: p.reason });
      continue;
    }
    if (head?.kind === 'review' && dispatch.needsReviewTune?.(to, head.work)) { held++; continue; }
    if (head) candidates.push({ key: `${to}/${head.key}`, work: head.work, to, reason: `${head.assignment} is waiting to start` });
    else if (p) {
      const work = works[p.id], id = p.request?.split('/').at(-1);
      const type = work?.requests?.find(r => r.id === id)?.type;
      if (!isBlocked(work, p.assignmentId || id, type)) candidates.push({ key: `${to}/${p.request || p.id}/${p.action}`, work: p.id, to, reason: p.reason });
    }
  }
  return { candidates, held };
}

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
