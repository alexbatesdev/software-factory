// Which record a task or PR belongs to. Derived from the records themselves (source key + aliases), never stored apart.
import { prKey } from './units.mjs';
import { TERMINAL, PRE_QUEUE, trackOf } from './work.mjs';

/** key (tw-n, repo-n) → record id: each record's source, aliases and linked PR. */
export function sourceIndex(state) {
  const idx = new Map();
  const works = Object.values(state.work);
  // A record's own source outranks another's alias, which outranks a link: a task linking a PR never shadows the PR's record.
  // An absorbed placeholder's source now belongs to the record that absorbed it (via that record's alias).
  for (const keysOf of [w => w.completion?.absorbedInto ? [] : [w.source?.key], w => w.aliases || [], w => [prKey(w.links?.pr)]])
    for (const w of works) for (const k of keysOf(w)) if (k && !idx.has(k)) idx.set(k, w.id);
  return idx;
}

/** A record the poller made that nobody has taken up: safe to fold into the record that carries the work. */
export const isPlaceholder = w => w.source?.type === 'pr' && [...PRE_QUEUE, 'proposed'].includes(w.phase) && !(w.assignments || []).length && !w.owner;

// Branches name their Teamwork task last (alex/<area>/<slug>/<tw-id>).
const taskOfBranch = branch => { const m = String(branch || '').match(/\/(\d{6,})$/); return m ? `tw-${m[1]}` : null; };

// W-180: from this moment a PR also joins the one live record whose notes or assignments name its branch; older rows replay as decided.
export const BRANCH_IN_NOTES_FROM = '2026-11-05T20:00:00.000Z';
const LIVE = ['queued', 'started', 'blocked'];

// W-712: from this moment a PR on a branch several live records carry (one coordinated job) joins all of them.
export const SHARED_BRANCH_FROM = '2026-12-01T19:00:00.000Z';
// W-802: from this moment a new PR on a live record's own branch replaces the PR the record carried.
export const RECUT_FROM = '2026-12-04T18:00:00.000Z';
/** The live, PR-less records with a live assignment whose branch link, notes or assignment text name this exact branch. */
function namedBranchOwners(state, branch) {
  if (!branch || branch.length < 8) return [];
  return Object.values(state.work).filter(w => !TERMINAL.includes(w.phase) && !w.links?.pr && (w.assignments || []).some(a => LIVE.includes(a.status))
    && (w.links?.branch === branch || JSON.stringify([w.updates.map(u => u.text), w.assignments.map(a => [a.brief, a.evidence])]).includes(branch))).map(w => w.id);
}
// The record a shared branch's PR is keyed to: the one whose task the branch names last (alex/<slug>-<tw-id>), else the oldest.
const primaryOf = (state, ids, branch) => {
  const tw = String(branch).match(/[-/](\d{6,})$/)?.[1];
  return ids.find(id => tw && state.work[id].source?.key === `tw-${tw}`) || [...ids].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))[0];
};

/** W-802: a re-cut (a support PR moved to production on a new branch) is a new PR on the exact branch a live job's record names. */
export const isRecut = (w, item, now) => item.kind === 'pr' && !!now && now >= RECUT_FROM && !!item.branch && !TERMINAL.includes(w.phase)
  && w.links?.branch === item.branch && !!w.links?.pr && prKey(w.links.pr) !== item.id && (w.assignments || []).some(a => LIVE.includes(a.status));

/**
 * The live record a newly seen source item should join instead of getting its own, if any.
 * @param now the row's time in the reducer (gates rules added later); omitted, only the original rules apply
 */
export function ownerOf(state, item, idx = sourceIndex(state), now = null) {
  if (idx.has(item.id)) return { id: idx.get(item.id), why: 'known' };
  const task = item.kind === 'pr' && idx.get(taskOfBranch(item.branch));
  if (task && !TERMINAL.includes(state.work[task].phase)) {
    // A task already carried by another PR never takes a second one; the new PR gets its own record to be sorted out.
    const other = prKey(state.work[task].links?.pr);
    if (other && other !== item.id) return null;
    return { id: task, why: `branch names ${taskOfBranch(item.branch)}` };
  }
  const recut = Object.values(state.work).filter(w => isRecut(w, item, now));
  if (recut?.length === 1) return { id: recut[0].id, recut: true, why: `it is a re-cut on ${item.branch}, replacing ${recut[0].links.pr}` };
  const named = item.kind === 'pr' && now && now >= BRANCH_IN_NOTES_FROM ? namedBranchOwners(state, item.branch) : [];
  if (named.length === 1) return { id: named[0], why: `its notes name branch ${item.branch}` };
  if (named.length > 1 && now >= SHARED_BRANCH_FROM) {
    const id = primaryOf(state, named, item.branch);
    return { id, also: named.filter(x => x !== id), why: `its notes name branch ${item.branch}, shared with ${named.filter(x => x !== id).join(', ')}` };
  }
  return null;
}

/** A record's same-work partners, whichever side recorded the link (W-812: W-674 named W-675; W-675 named no one). */
export const sameWorkPartners = (works, id) => {
  const named = x => (x?.related || []).filter(r => r.kind === 'same-work').map(r => r.to);
  return [...new Set([...named(works[id]), ...Object.values(works).filter(x => named(x).includes(id)).map(x => x.id)])];
};

/**
 * Who holds a PR link a record is about to take: null when free or already its own, a placeholder to absorb,
 * or a refusal naming the record that already carries it.
 */
export function claimPr(state, id, url, idx = sourceIndex(state)) {
  const key = prKey(url), holder = key && idx.get(key);
  if (!holder || holder === id) return null;
  const partners = new Set([...sameWorkPartners(state.work, id), state.work[id].parent]);
  if (partners.has(holder)) return null;
  if (isPlaceholder(state.work[holder])) return { absorb: holder, key };
  throw new Error(`${key} already belongs to ${holder}.`);
}

/** A record refreshed from its own source item: title, links, upstream and the task's acceptance criteria. */
// From here a task's description fills an empty objective (W-303: triage had nothing to read).
const OBJECTIVE_FROM = '2026-11-09T20:15:00.000Z';
export function refresh(w, item, parseAcs, now = '') {
  const acs = item.kind === 'task' ? parseAcs(item.description) : [];
  const next = { ...w, title: item.title, upstream: item.noFeedback ? 'gone' : 'open', repo: item.repo || w.repo,
    links: { ...w.links, source: item.url, ...(item.kind === 'pr' ? { pr: item.url, branch: item.branch } : {}) } };
  if (item.kind === 'task' && item.description && !w.objective && now >= OBJECTIVE_FROM) next.objective = item.description;
  if (item.support) next.support = true;
  if (acs.length && JSON.stringify(acs) !== JSON.stringify(w.acs?.items)) next.acs = { items: acs, source: `TW ${item.ref}` };
  return next;
}

/**
 * observe_source / source_gone commands for what changed between the records and one source's fresh read.
 * @param cfg {exclude}
 */
export function sourceCommands(state, items, sourceType, parseAcs, cfg = {}) {
  const idx = sourceIndex(state), cmds = [];
  for (const it of items.values()) {
    const o = ownerOf(state, it, idx), w = o && state.work[o.id];
    // A PR key a live record holds with no PR link is linked by the next observe (W-418).
    const unlinked = w && it.kind === 'pr' && (w.aliases || []).includes(it.id) && (!w.links?.pr || isRecut(w, it, cfg.now ?? new Date().toISOString())) && !TERMINAL.includes(w.phase);
    if (unlinked || !w || w.source?.key !== it.id && !(w.aliases || []).includes(it.id) || w.source?.key === it.id && JSON.stringify(refresh(w, it, parseAcs, cfg.now ?? new Date().toISOString())) !== JSON.stringify(w)) cmds.push({ kind: 'observe_source', payload: it });
  }
  for (const w of Object.values(state.work)) {
    if (w.source?.type === sourceType && w.upstream === 'open' && !items.has(w.source.key)) cmds.push({ kind: 'source_gone', target: w.id, payload: {} });
  }
  return cmds;
}
