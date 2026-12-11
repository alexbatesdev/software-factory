// Questions for Alex: asked by a seat, answered by Alex through local-head, routed by the questions router, acked by whoever acts.
const fail = msg => { throw new Error(msg); };
/** Every id a question to Alex can carry: DQ-n decisions (TB-n before W-683), and SO-n sign-offs (support checkpoints, W-682). */
export const QUESTION_ID = /^(TB|DQ|SO)-\d+$/;
/** A decision's id, either series (W-683). */
export const DECISION_ID = /^(TB|DQ)-\d+$/;
// From here a new decision is DQ-n (Alex 11-30, W-683); the number continues TB-n's, so no number names two questions.
const DQ_FROM = '2026-12-04T20:15:00.000Z';
// W-1054: asks filed from here store plain-string options as {key, text}; older rows are read through the same helper.
const OPTIONS_FROM = '2026-12-11T18:00:00.000Z';
/** Options as {key, text}: a string takes its key from a leading "(x)", else the first letter no other option uses. */
export function optionsOf(options = []) {
  const lead = o => typeof o === 'string' ? o.match(/^\s*\(([a-z0-9]+)\)\s*/i) : null;
  const used = new Set((options || []).map(o => typeof o === 'string' ? lead(o)?.[1].toLowerCase() : String(o.key).toLowerCase()).filter(Boolean));
  let next = 0;
  const free = () => { while (used.has(String.fromCharCode(97 + next))) next++; used.add(String.fromCharCode(97 + next)); return String.fromCharCode(97 + next); };
  return (options || []).map(o => { if (typeof o !== 'string') return o; const m = lead(o); return m ? { key: m[1], text: o.slice(m[0].length) } : { key: free(), text: o }; });
}
/** Phase 5: what kind of escalation a question is, so Slack routing (Phase 5.5) can pick who it goes to. Optional. */
export const ESCALATION_TAGS = ['pr-proposal', 'key-decision', 'ambiguous-task', 'prod-query', 'product-decision', 'other'];
/** Where the factory asked a question off the dashboard, named for people: one place decides it for relays and the away report. */
const PLACES = { thread: r => `review thread ${r.url || r.target}`, pr: r => `PR discussion ${r.url || r.target}`, teamwork: r => `Teamwork task ${r.target}` };
export const placeName = r => PLACES[r.channel](r);

/** Apply an ask / answer / route / question_ack / question_amend row to state.questions in place; returns the question id. */
export function foldQuestion(state, { kind, target, payload: p, ctx }) {
  if (kind === 'ask') {
    if (!p.title) fail('A question needs a title.');
    if (p.work && !state.work[p.work]) fail(`There is no work item ${p.work}.`);
    // A question raised by PR feedback names its review thread, so the factory can ask it there (Alex, 11-20, W-639).
    if (p.audience != null && !['product', 'dev'].includes(p.audience)) fail('audience is product (the Teamwork task decides it) or dev (the PR decides it).');
    if (p.tag != null && !ESCALATION_TAGS.includes(p.tag)) fail(`tag is one of ${ESCALATION_TAGS.join(', ')}.`);
    let thread = null;
    if (p.threadId) {
      const w = state.work[p.work] || fail('A question on a review thread needs the work item whose PR has it.');
      if (!(w.findings || []).some(f => f.source?.type === 'threads' && f.source.ids?.includes(p.threadId))) fail(`GitHub never reported thread ${p.threadId} on ${p.work}'s PR.`);
      thread = { id: p.threadId, pr: w.links.pr };
    }
    // The ask row records its series, so a replay numbers it exactly as it was first filed.
    const id = p.series === 'SO' ? `SO-${(state.nextCheckpoint = (state.nextCheckpoint || 1) + 1) - 1}` : `${ctx.now >= DQ_FROM ? 'DQ' : 'TB'}-${state.nextQuestion++}`;
    // Origin fields carry where the question came from (Alex, 10-22: every decision names what prompted it).
    const origin = Object.fromEntries(['promptedBy', 'why', 'ac', 'recommendWhy', 'item', 'wwbd'].map(k => [k, p[k] ?? null]));
    state.questions[id] = { title: p.title, options: ctx.now >= OPTIONS_FROM ? optionsOf(p.options) : p.options || [], recommend: p.recommend || null, work: p.work || null, ...origin, from: ctx.by, source: 'inbox', verification: 'verified', status: 'open', at: ctx.now, ...(thread && { thread }), ...(p.audience && { audience: p.audience }), ...(p.tag && { tag: p.tag }), ...(p.checkpoint && { checkpoint: p.checkpoint, details: p.details || {}, ...(p.head && { head: p.head }), ...(p.covers && { covers: p.covers }) }) };
    return id;
  }
  const q = state.questions[target] || fail(`There is no question ${target}.`);
  const next = structuredClone(q);
  if (kind === 'answer') {
    if (q.status === 'superseded') fail(`${target} was superseded by a later triage.`);
    if (q.checkpoint && p.choice === 'rec') fail(`${target} is a W-677 checkpoint: only Alex's own choice signs it off, never "rec".`);
    const choice = p.choice === 'rec' ? q.recommend : p.choice;
    const key = choice ? optionsOf(q.options).find(o => String(o.key).toLowerCase() === String(choice).toLowerCase())?.key || fail(`${target} has no option (${choice}).`) : null;
    next.status = 'answered';
    next.answer = { choice: key, note: String(p.note || '').slice(0, 2000), at: ctx.now, by: ctx.by, ...(p.contradicts && { contradicts: p.contradicts, quote: p.quote, priorShown: p.priorShown }) };
  } else if (kind === 'route') {
    if (q.status !== 'answered' || !p.to) fail(`${target} needs an answer and a "to" before it can be routed.`);
    if (q.answer.supersededBy) fail(`${target}'s answer is superseded by ${q.answer.supersededBy}; route that one.`);
    next.answer = { ...q.answer, routeTo: p.to, routedBy: ctx.by, routedAt: ctx.now, routes: [...(q.answer.routes || []), { to: p.to, by: ctx.by, note: String(p.note || '').slice(0, 500), at: ctx.now }] };
  } else if (kind === 'question_supersede') {
    // W-678: Alex's newer answer overrides this one; it stays on record, linked, so nobody acts on it.
    if (q.status !== 'answered') fail(`${target} has no answer to supersede.`);
    next.answer = { ...q.answer, supersededBy: p.by, supersededAt: ctx.now };
  } else if (kind === 'question_ack') {
    if (q.status !== 'answered') fail(`${target} has no answer to acknowledge.`);
    if (q.answer.routeTo && q.answer.routeTo !== ctx.by) fail(`${target} was routed to ${q.answer.routeTo}; only that seat acknowledges it.`);
    next.answer = { ...q.answer, ack: { by: ctx.by, outcome: p.outcome || 'received', note: p.note || null, at: ctx.now } };
  } else if (kind === 'question_verify') {
    // V1's triage runs filed questions unverified; the factory lead now decides whether each one should reach Alex.
    if (q.status !== 'open' || q.verification !== 'unverified') fail(`${target} is already verified or settled.`);
    if (!p.note) fail('Verifying a question needs a note saying why.');
    Object.assign(next, p.keep ? { verification: 'verified' } : { status: 'superseded' }, { verificationNote: String(p.note).slice(0, 500), verificationSource: `verified by ${ctx.by}` });
  } else if (kind === 'question_close') {
    // Settled without an answer, e.g. Alex merged the record's PR past it (W-248).
    if (q.status !== 'open') fail(`${target} is not open.`);
    Object.assign(next, { status: 'superseded', verificationNote: String(p.note || '').slice(0, 500), verificationSource: `closed by ${ctx.by}` });
  } else if (kind === 'question_route') {
    // W-639/W-640: asked where its owners decide it: its review thread, the Teamwork task (product) or the PR discussion (dev).
    if (q.route) fail(`${target} was already asked on ${q.route.channel}.`);
    if (!PLACES[p.channel] || !p.target) fail(`A routed question names its channel (${Object.keys(PLACES).join(', ')}) and target.`);
    next.route = { channel: p.channel, target: String(p.target), url: p.url || null, postedAt: ctx.now };
  } else if (kind === 'question_reply') {
    // A teammate's reply where the factory asked it; local-head judges whether it answers (Alex, 11-21).
    if (!p.id) fail('A reply needs its comment id.');
    if (!(q.replies || []).some(r => r.id === p.id)) next.replies = [...(q.replies || []), { id: p.id, by: p.by, body: String(p.body || '').slice(0, 2000), url: p.url || null, place: p.place || null, at: ctx.now }];
  } else if (kind === 'question_amend') {
    if (q.status !== 'open') fail(`${target} is not open; ask again instead.`);
    if (!p.note) fail('An amendment needs a note.');
    next.amendments = [...(q.amendments || []), { note: String(p.note).slice(0, 2000), by: ctx.by, at: ctx.now }];
  } else fail(`Unknown question command "${kind}".`);
  state.questions[target] = next;
  return target;
}
