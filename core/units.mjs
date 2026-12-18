// PR work units: once tasks are implemented in a PR, the PR's record is the unit that groups them, and follow-up
// work hangs off it as children. Membership is derived from links, coverage and relations; nothing else stores it. Pure.
import { TERMINAL, DEFAULT_REPO, LIVE_ASSIGNMENT, isFactoryWork, hotfixRepo, sameWorkPartners } from './work.mjs';

/** `repo-n` for a GitHub PR URL, the key the board files PRs under. */
export const prKey = url => { const m = String(url || '').match(/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/); return m ? `${m[1]}-${m[2]}` : null; };

/** The PR-shaped record that holds its PR's key: a poller PR record, an agent-filed PR record, or PR feedback. */
export function isPrUnit(w, bySource) {
  if (!w) return false;
  const k = w.source?.type === 'pr' ? w.source.key : prKey(w.links?.pr);
  return !!k && bySource[k] === w.id && (['pr', 'agent'].includes(w.source?.type) || w.kind === 'pr-feedback');
}

/** The units a task is implemented in: the PR it links, PRs in its open-pr coverage, and same-work PR records. */
export function unitsOf(w, works, bySource) {
  if (!w || isPrUnit(w, bySource)) return [];
  const urls = [w.links?.pr, ...(w.coverage?.state === 'open-pr' ? (w.coverage.prs || []).map(p => p.url) : [])].filter(Boolean);
  const ids = new Set();
  for (const u of urls) { const id = bySource[prKey(u)]; if (id && id !== w.id && isPrUnit(works[id], bySource)) ids.add(id); }
  for (const id of sameWorkPartners(works, w.id)) if (isPrUnit(works[id], bySource)) ids.add(id);
  return [...ids];
}

/** One pass over the board: members and children per unit, and units per task. */
export function groupIndex(works, bySource) {
  const members = {}, children = {}, units = {};
  for (const w of Object.values(works)) {
    const us = unitsOf(w, works, bySource);
    if (us.length) units[w.id] = us;
    for (const u of us) (members[u] ||= []).push(w.id);
    if (w.parent && works[w.parent]) (children[w.parent] ||= []).push(w.id);
  }
  return { members, children, unitsOf: units };
}

function mergePrs(w, works, bySource) {
  const pr = w.links?.pr, holder = works[bySource[prKey(pr)]];
  const units = unitsOf(w, works, bySource).map(id => works[id].links?.pr);
  // A Teamwork partner can hold this shared hotfix's key without being a standalone PR unit (W-905).
  if (pr && holder && holder.id !== w.id && holder.links?.pr === pr && sameWorkPartners(works, w.id).includes(holder.id)) {
    // A re-cut keeps the old PR key as an alias. Coverage recorded before the re-cut can still name it.
    const aliases = new Set([...(w.aliases || []), ...(holder.aliases || [])]);
    const coverage = w.coverage?.state === 'open-pr' ? w.coverage.prs || [] : [];
    return [...new Set([pr, ...units, ...coverage.map(p => p.url).filter(url => !aliases.has(prKey(url)))])];
  }
  if (units.length) return [...new Set(units)];
  return pr && (holder?.id === w.id || isPrUnit(w, bySource)) ? [pr] : [];
}

/**
 * Records eligible for a merge event once every PR implementing them has merged.
 * Partial coverage is raised for a decision. A support record still needs customer confirmation after its merge.
 * @param ctx {prState: url => 'OPEN'|'MERGED'|'CLOSED'|null, openQuestions: id => n, track: w => 'excluded'|...}
 */
export function mergeCloses(works, bySource, { prState, openQuestions, track }, records = Object.values(works)) {
  const out = [];
  // Alex's merge is his decision, so a wait or open question doesn't hold the record open (W-248); it is named in the close.
  const live = w => w && !TERMINAL.includes(w.phase) && w.phase !== 'awaiting_confirmation' && track(w) !== 'excluded';
  for (const w of records) {
    if (!live(w)) continue;
    const prs = mergePrs(w, works, bySource);
    if (!prs.length || !prs.every(url => url && prState(url) === 'MERGED')) continue;
    const n = openQuestions(w.id), outstanding = [w.waitingOn && `waiting on ${w.waitingOn.who}: ${w.waitingOn.what}`, n && `${n} open question(s)`].filter(Boolean);
    // Partial or unknown coverage means work is left beyond the PR: raised to Alex, not closed.
    const c = { id: w.id, outstanding, ...(['partial', 'unknown', 'none'].includes(w.coverage?.state) && { raise: true }) };
    out.push({ ...c, prs });
  }
  return out;
}

/** Build the per-record transition after GitHub re-verifies the PRs. Customer confirmation is a separate decision. */
export function mergeCommands(c, prs, questions, support) {
  if (c.raise || !c.prs.every(url => prs.some(p => p.url === url && p.state === 'MERGED')) || prs.length !== c.prs.length) return [];
  const open = Object.entries(questions).filter(([, q]) => q.work === c.id && q.status === 'open' && q.checkpoint !== 'confirmed');
  return [{ kind: 'event', target: c.id, payload: { type: 'merged', prs, support, ...(c.outstanding.length && { outstanding: c.outstanding }) } },
    ...open.map(([id]) => ({ kind: 'question_close', target: id, payload: { note: `${c.id}'s PR merged, which settles it` } }))];
}

/** Merge holds (W-292): `urls` to read, and with prState the {id, pr} holds whose PR merged (`released`) or closed unmerged (`closed`). A bare #N is in the record's repo. */
export const prRefUrl = (w, pr, owner) => (pr.startsWith('#') ? `https://github.com/${owner}/${w.repo || DEFAULT_REPO}/pull/${pr.slice(1)}` : pr);
export const PR_REF = /^(#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)$/;

export function holdReleases(works, owner, prState = () => null) {
  const live = Object.values(works).filter(w => !TERMINAL.includes(w.phase));
  const holds = live.flatMap(w => (w.externalDeps || []).filter(d => d.pr).map(d => ({ id: w.id, pr: d.pr, url: prRefUrl(w, d.pr, owner) })));
  const parkedOn = live.flatMap(w => (w.assignments || []).filter(a => a.status === 'blocked' && PR_REF.test(a.waitingOn || '')).map(a => prRefUrl(w, a.waitingOn, owner)));
  // A record parked with waitingOn a PR (W-436): released on merge, reported on close, to whoever parked it.
  const waits = live.filter(w => PR_REF.test(w.waitingOn?.who || '')).map(w => ({ id: w.id, pr: w.waitingOn.who, to: w.waitingOn.by, url: prRefUrl(w, w.waitingOn.who, owner) }));
  const on = st => waits.filter(x => prState(x.url) === st).map(({ id, pr, to }) => ({ id, pr, to }));
  return { urls: [...new Set([...holds.map(h => h.url), ...parkedOn, ...waits.map(x => x.url)])], released: holds.filter(h => prState(h.url) === 'MERGED').map(({ id, pr }) => ({ id, pr })),
    closed: holds.filter(h => prState(h.url) === 'CLOSED').map(({ id, pr }) => ({ id, pr })), waitsMerged: on('MERGED'), waitsClosed: on('CLOSED') };
}

/** Question holds (Alex, 11-09): the {id, question} holds whose question Alex answered (`released`) or that closed unanswered (`closed`). */
export function questionHolds(works, questions) {
  const holds = Object.values(works).filter(w => !TERMINAL.includes(w.phase)).flatMap(w => (w.externalDeps || []).filter(d => d.question).map(d => ({ id: w.id, question: d.question })));
  const status = h => questions[h.question]?.status;
  return { released: holds.filter(h => ['answered', 'settled'].includes(status(h))), closed: holds.filter(h => status(h) === 'superseded') };
}

/** Every PR whose state a live record's merge-close needs: its own and its units', even a finished unit's (W-51). */
export function watchedPrs(works, bySource) {
  return [...new Set(Object.values(works).filter(w => !TERMINAL.includes(w.phase)).flatMap(w => [w.links?.pr, ...mergePrs(w, works, bySource)]).filter(Boolean))];
}

/** Review-dated holds whose date has passed (W-317): {id, by, reviewer}. The caller notifies; nothing here releases a hold. */
export function reviewsDue(works, now, { lead = 'factory lead' } = {}) {
  const today = String(now).slice(0, 10);
  // W-785: a deferred hold with no review date of its own is looked at again two weeks after it was set, by the factory lead.
  const deferredDue = (w, d) => d.deferred && d.at && !(w.externalDeps || []).some(x => x.review) ? new Date(Date.parse(d.at) + 14 * 864e5).toISOString().slice(0, 10) : null;
  return Object.values(works).filter(w => !TERMINAL.includes(w.phase)).flatMap(w => (w.externalDeps || []).flatMap(d =>
    d.review && d.review.by < today ? [{ id: w.id, by: d.review.by, reviewer: d.review.reviewer }]
      : deferredDue(w, d) && deferredDue(w, d) < today ? [{ id: w.id, by: deferredDue(w, d), reviewer: lead, deferred: d.deferred }] : []));
}

const SHA_IN = /\b[0-9a-f]{7,40}\b/g;
/**
 * W-785: a record parked only on a factory restart, once the running server has what it waited for: every factory commit
 * it names is in the server's build, or (naming none) the park predates the server's start. A park that also waits on
 * someone ("and Alex runs …", "then …") is left alone. known(sha) and live(sha) answer for the factory repo.
 */
export function staleRestartParks(works, { boot, known, live }) {
  return Object.values(works).filter(w => !TERMINAL.includes(w.phase) && w.waitingOn?.who).flatMap(w => {
    const who = String(w.waitingOn.who);
    // The factory server's own restart, never another seat's (W-791: "the next fresh restart of a stream supervisor by the factory").
    if (!/\b(factory|server)( server)? restart|\brestart(s|ing)? (of |onto |on )?(the )?(factory|server)\b|\bfactory down\/up/i.test(who) || /\b(and|then|runs?|run|lifts?|decide|Alex:)\b/i.test(who.replace(/\(loads? [^)]*\)/gi, ''))) return [];
    const shas = [...new Set([...`${who} ${w.waitingOn.what || ''}`.matchAll(SHA_IN)].map(m => m[0]))].filter(known);
    const ok = shas.length ? shas.every(live) : !(who.match(SHA_IN)) && !!w.waitingOn.at && w.waitingOn.at < boot;
    return ok ? [{ id: w.id, shas, who }] : [];
  });
}

/** W-785: an active record whose PR closed unmerged, outside the approval wait (closedPrWithdrawals has that), gets one close-or-keep question. */
export function closedPrAsks(works, prs, questions = {}) {
  const asked = new Set(Object.values(questions).map(q => q.item).filter(Boolean));
  return Object.values(works).filter(w => !TERMINAL.includes(w.phase) && !['awaiting_human_approval', 'ready_for_human'].includes(w.phase) && w.links?.pr
    && prs.get(w.links.pr)?.state === 'CLOSED' && !asked.has(`closed-pr:${w.links.pr}`) && !(w.assignments || []).some(a => ['started', 'blocked'].includes(a.status)))
    .map(w => ({ kind: 'ask', payload: { work: w.id, item: `closed-pr:${w.links.pr}`, promptedBy: `GitHub shows ${w.links.pr} closed without merging while ${w.id} is still ${w.phase}.`,
      title: `${w.id} "${String(w.title || '').slice(0, 80)}": its PR #${w.links.pr.split('/pull/')[1]} was closed unmerged. Close the record?`,
      options: [{ key: 'a', text: 'Close it: the work is no longer wanted' }, { key: 'b', text: 'Keep it: the work still matters (a new PR or a reopened one)' }], recommend: 'a',
      why: 'A closed PR on an active record means the record no longer describes live work, or the work needs a new PR (W-785).',
      wwbd: 'No passage settles whether work whose PR was closed is still wanted.' } }));
}

const HOUR = 3600000, ago = (now, t) => Date.parse(now) - Date.parse(t || 0);
/** Contradictions the hourly audit routes to the factory lead (W-317): {id, kind, evidence, next, key (told once per key)}. Detects only; mergeTick repairs merges. */
export function contradictions(state, { prState = () => null, now, parkedOf = () => [] }) {
  const out = [], add = (id, kind, evidence, next, key = `${kind}/${id}`) => out.some(c => c.id === id && c.kind === kind) || out.push({ id, kind, evidence, next, key });
  const resumedAt = Object.fromEntries(Object.values(state.messages || {}).filter(m => m.about?.resume).map(m => [m.about.resume, m.at]));
  for (const w of Object.values(state.work).filter(w => TERMINAL.includes(w.phase)))
    for (const a of (w.assignments || []).filter(a => ['queued', 'started', 'blocked'].includes(a.status)))
      add(w.id, 'closed-with-live-job', `${w.id} is ${w.phase} but ${a.id} (${a.kind || 'job'}, ${a.owner || 'no owner'}) is still ${a.status}`, `cancel ${a.id} with the evidence that its work ended`);
  for (const w of Object.values(state.work).filter(w => !TERMINAL.includes(w.phase))) {
    if (['awaiting_human_approval', 'ready_for_human'].includes(w.phase) && prState(w.links?.pr) === 'MERGED')
      add(w.id, 'merged-awaiting', `${w.links.pr} reads MERGED but the record is still ${w.phase}`, 'check why merge-close skipped it (coverage beyond the PR?) and close or re-scope it');
    for (const a of w.assignments || []) {
      const sent = resumedAt[`${w.id}/${a.id}/v${a.version}`];
      if (a.status === 'blocked' && sent && ago(now, sent) > 2 * HOUR)
        add(w.id, 'answered-still-blocked', `${a.id} was told to resume at ${sent} (${a.waitingOn} cleared) and is still blocked`, `ask its supervisor to brief it or re-block it on what it really waits on`);
      const p = a.status === 'blocked' && !sent && parkedOf(w.id).find(x => x.assignmentId === a.id && x.cleared);
      const clearedAt = p && [(a.history || []).at(-1)?.at, state.work[a.waitingOn]?.updatedAt, state.questions?.[a.waitingOn]?.answer?.at].filter(Boolean).sort().at(-1);
      // W-1294: a cleared job waits behind its busy stream with no limit; past one, the lead hears.
      if (p && ago(now, clearedAt) > 2 * HOUR) {
        const listed = (w.requests || []).find(r => r.id === a.id)?.findings;
        const since = listed ? (w.findings || []).filter(f => f.status === 'open' && !listed.includes(f.id)).map(f => f.id) : [];
        add(w.id, 'cleared-not-resumed', `${a.id} (${a.kind || 'job'}) has been blocked on ${a.waitingOn} since ${(a.history || []).at(-1)?.at}; that cleared by ${clearedAt} and no resume was sent${since.length ? `. Open findings its brief predates: ${since.join(', ')}` : ''}`,
          `have ${w.stream || 'its supervisor'} resume it now, or cancel it if what it was for is settled`);
      }
      const unwatched = a.status === 'blocked' && parkedOf(w.id).find(x => x.assignmentId === a.id && !x.watched), blockedAt = (a.history || []).at(-1)?.at || a.at;
      if (unwatched && ago(now, blockedAt) > 12 * HOUR) {
        const ci = /\bCI\b|circleci|rerun/i.test(a.waitingOn) && (w.findings || []).find(f => f.status === 'open' && f.source?.type === 'ci');
        add(w.id, 'blocked-unwatched', `${a.id} (${a.kind || 'job'}) has been blocked since ${blockedAt} on "${a.waitingOn}", which nothing the factory watches will clear`,
          ci ? `nothing reruns CI at this head on its own: have ${w.stream || 'its supervisor'} fix ${ci.id}, or settle it naming one CircleCI rerun (DQ-332); if trigger_run is denied to it, that is a blocker for local-head, not a wait`
            : `have ${w.stream || 'its supervisor'} re-block it on what clears it (a DQ, a W-n or a PR), resume it, or cancel it`, `blocked-unwatched/${w.id}/${a.id}/v${a.version}`);
      }
      const last = [a.at, ...(w.updates || []).map(u => u.at)].sort().at(-1);
      if (a.status === 'started' && ago(now, last) > 6 * HOUR)
        add(w.id, 'started-silent', `${a.id} started with no note since ${last}`, 'check the worker pane; record progress, block it, or cancel it');
    }
    // A record parked on a recorded wait (a project hold, a capacity stop) is already visible as waiting; its conflict waits with it.
    const conflict = !w.waitingOn && (w.findings || []).find(f => f.status === 'open' && f.source?.type === 'conflict' && f.source.at);
    if (conflict && ago(now, conflict.source.at) > 2 * HOUR && !(w.assignments || []).some(a => a.status === 'started'))
      add(w.id, 'conflict-open', `${conflict.id} (${w.links?.pr || 'its PR'} conflicts with ${conflict.source.base || 'main'}) has been open since ${conflict.source.at} with no round running`,
        `get its fixes round onto a free stream now (it is a merge of ${conflict.source.base || 'main'}), or say what holds it`, `conflict-open/${w.id}/${conflict.id}`);
    const fix = isFactoryWork(w) && !(w.externalDeps || []).length && !w.waitingOn && (w.updates || []).find(u => /\b[0-9a-f]{7,40}\b/.test(u.text || ''));
    if (fix && ago(now, w.updatedAt) > 24 * HOUR)
      add(w.id, 'factory-fix-open', `a note names a commit ("${fix.text.slice(0, 80)}") and nothing has moved since ${w.updatedAt}`, 'resolve it with that commit, or say what is left');
  }
  return out;
}

/**
 * W-571: a record waiting for approval whose own PR GitHub shows closed unmerged, with nothing running and no hold, leaves the wait:
 * withdrawn, as W-378 allows for a closed PR. Reopening the record is the way back if the work still matters.
 */
export function closedPrWithdrawals(works, prs) {
  return Object.values(works).filter(w => ['awaiting_human_approval', 'ready_for_human'].includes(w.phase) && w.links?.pr && prs.get(w.links.pr)?.state === 'CLOSED'
    && !w.waitingOn && !(w.externalDeps || []).length && !(w.assignments || []).some(a => LIVE_ASSIGNMENT.includes(a.status)))
    .map(w => ({ work: w.id, pr: w.links.pr, cmd: { kind: 'event', target: w.id, payload: { type: 'withdraw',
      note: `its PR #${w.links.pr.split('/pull/')[1]} was closed on GitHub without merging, so it left the approval wait (W-571). If the work still matters, reopen the PR and the record.` } } }));
}

/** Phase 5: a merged support record closed as done but not yet confirmed complete in Teamwork. */
export const watched = w => w.phase === 'done' && !!w.completion?.watch && !w.completion.confirmed;
const STALE_MS = 7 * 86400000;
/** Phase 5 (Alex 12-09): watched records merged over a week ago, for a human to verify. */
export const staleWatched = (works, nowMs) => Object.values(works).filter(w => watched(w) && nowMs - Date.parse(w.completion.mergedAt) >= STALE_MS)
  .map(w => ({ id: w.id, title: w.title, mergedAt: w.completion.mergedAt, prs: w.completion.prs.map(p => p.url) }));

/** A PR read off production needs a backport unless an open release PR into production already holds it (W-808). */
export const needsBackport = r => !r.on && !r.release;

/** W-800: merged support records whose production state is unread, or read off production more than everyMs ago (a release may carry it). */
export function productionChecks(works, isSupport, nowMs, everyMs = 3600000) {
  return Object.values(works).filter(w => (w.phase === 'awaiting_confirmation' || watched(w)) && w.completion?.kind === 'merged' && isSupport(w.id) && hotfixRepo(w)
    && (!w.production || (!w.production.on && nowMs - Date.parse(w.production.at) >= everyMs)))
    .map(w => {
      // Once its backport merged, that PR is what carries the fix to production.
      // Backports are per PR: records sharing a PR (W-674, W-675 on #9176) share its one backport.
      const own = w.completion.prs.map(p => p.url), carries = b => b.backportOf && own.includes(b.backportPr);
      const bp = Object.values(works).find(b => carries(b) && b.phase !== 'cancelled' && b.completion?.kind === 'merged');
      // A dropped backport is a decision (W-808: Alex dropped W-808), so the factory never cuts another for that PR.
      return { id: w.id, prs: (bp || w).completion.prs.map(p => p.url), backport: Object.values(works).some(carries) };
    });
}
