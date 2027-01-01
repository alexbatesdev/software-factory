// The Sentry scout (Alex, 11-09): a free stream with nothing to dispatch looks in Sentry for errors worth a small fix.
// Pure: the server creates the record the plan names, and auto-dispatch sends it like any job.
import { busyStreams, canTake } from './dispatch.mjs';
import { TERMINAL, DEFAULT_REPO, isFactoryWork } from './work.mjs';

/** Sentry issue ids (from issue URLs) and short ids of the scanned projects in a text. */
function sentryIds(text, projects) {
  // ponytail: a bare numeric id with no URL isn't recognised; cite the URL.
  const names = [...projects].sort((a, b) => b.length - a.length).map(p => p.toUpperCase()).join('|');
  // All-letter ids (BUILT-ETM) are real, so no digit is required; a stray word like BUILT-IN only adds a harmless skip (W-348).
  const short = new RegExp(`\\b(?:${names})-[0-9A-Z]+\\b`, 'g');
  return [...String(text).matchAll(/sentry\.io\/(?:organizations\/[\w-]+\/)?issues\/(\d+)/g)].map(m => m[1]).concat([...String(text).matchAll(short)].map(m => m[0]));
}
const textOf = w => [w.title, w.objective, ...Object.values(w.links || {}), ...(w.updates || []).map(u => u.text)].join('\n');

// An inventory entry or a classification example in a factory policy note is evidence, not a product issue claim.
function trackedIds(w, projects) {
  if (w.kind === 'scout') return [];
  const text = isFactoryWork(w) ? [w.title, ...Object.values(w.links || {})].join('\n') : textOf(w);
  return sentryIds(text, projects);
}
export function sentryCited(works, projects) {
  return [...new Set(works.flatMap(w => trackedIds(w, projects)))].sort();
}

/** W-608: each Sentry id in `text` that a record other than a scout already cites, with the records citing it. */
export function sentryTracked(works, projects, text) {
  const ids = new Set(sentryIds(text, projects)), out = {};
  for (const w of works) for (const id of trackedIds(w, projects)) if (ids.has(id)) out[id] = [...new Set([...(out[id] || []), w.id])];
  return out;
}

// W-909: Enterprise is the event tag built.customer_tier's alias (lib/observability_context.rb); built-rails-eu events carry no tier.
const ENTERPRISE = { query: 'built.customer_tier:cedar' };

const PROD = "--query 'environment:production'";

/** W-994: how an sbx worker reads Sentry (DQ-351: the read-only sbx token, never the Sentry MCP's OAuth). */
export const SENTRY_READS = 'Read Sentry only with built-rails `bin/obs` (it uses the read-only $SENTRY_AUTH_TOKEN the sandbox already has): `bin/obs issues --from <start> --to <end> ' + PROD + '` (UTC, whole seconds; `--since` refuses windows over 7d) and `bin/obs issue <ID>`, `-e eu-prod` for built-rails-eu, `--tier enterprise` for the tier filter, `bin/obs raw sentry /api/0/…` for any other read, `-n` to see the call. Never the Sentry MCP or an OAuth consent. A 401 or 403 is a blocker: report it and name ~/Code/plans/spamton-sentry-token-check.sh for Alex.';

/** The scout's brief, one template. */
export function scoutBrief({ projects, maxProposals, enterprise: { query, projects: tiered = projects } = ENTERPRISE }, skip, recheck = [], scan) {
  const sec = t => t.replace(/\.\d+Z$/, 'Z');
  const scope = scan ? `Project ${scan.project} only. Search unresolved production issues with lastSeen >= ${scan.start} and lastSeen < ${scan.end} (UTC): \`bin/obs issues${scan.project === 'built-rails-eu' ? ' -e eu-prod' : ''} --from ${sec(scan.start)} --to ${sec(scan.end)} ${PROD}\`.` : `Search unresolved production issues seen in the last 14 days in ${projects.join(', ')} (\`bin/obs issues ${PROD}\`).`;
  const priority = `Enterprise Client Error: any production error from an Enterprise tenant, JS or Ruby. Select it with the event tag (W-909, verified on BUILT-GJ5): \`is:unresolved environment:production ${query || ENTERPRISE.query}\`, on issues, or on errors with fields issue, count(), count_unique(user), min/max(timestamp). The tier value is an alias, not the word; free-text "enterprise" finds nothing. Some Ruby events carry built.company_id but no tier, so this can under-count.`;
  const noGap = 'a missing tier is not a coverage gap.';
  const pass = scan?.pass === 'other' ? (tiered.includes(scan.project) ? `Search other fixable errors. Exclude verified Enterprise Client Error matches already covered by the priority pass. An event with no tier tag is not a verified match: review it here, and ${noGap}` : `Search fixable errors. ${scan.project} events carry no tier tag and it has no Enterprise pass: review every error, and ${noGap}`) : `Check ${priority}${scan ? ' This pass covers that class only.' : ' Check this class across the configured projects before other fixable errors.'}`;
  return [
    `Sentry scout: find up to ${maxProposals} production errors worth a small, safe fix in built-rails. No code, no branch, no PR.`,
    SENTRY_READS,
    `1. ${scope} ${pass} Rank by users affected, then event count. Compare short ID, last seen, counts and customer impact against prior scout evidence. Revisit a skipped candidate only for new activity or evidence.`,
    `2. Skip issues the factory already tracks: ${skip.length ? skip.join(', ') : 'none yet'}.`,
    `3. WWBD: "Before building, confirm the thing is actually broken and actually matters." For at most ${maxProposals} candidates, trace the stack to the failing frame (file:line), try to reproduce it, and decide whether a small, safe fix exists. Skip noise (bots, third-party, already fixed on main) and anything too big to be small.`,
    `Read and reproduce in a fresh worktree off origin/main, never the clone's base checkout (it may be on production, with different gems); run any spec there, after bundle install if Bundler asks.`,
    `4. File each as a progress discovery on this record. discovery: one line naming the error and its file:line. text: the Sentry link, events and users affected, first and last seen, the failing frame file:line, the root cause labelled "reproduced" or "not reproduced", and the proposed fix scope.`,
    `5. Report project, exact filters, UTC bounds, pages/cursors, result counts, proposals and skip reasons. "Zero matches" requires an authorized, successful search with verified filters and exhausted pagination. A denial, unsupported filter, missing classification, timeout or unexamined tail is incomplete coverage. Record the last successful page, remaining cursor and any access decision for Alex. Use read-only access and omit customer payloads.`,
    ...(scan ? [`Start the final noChange.evidence with its own line "Coverage: complete" only when this scope was fully searched, otherwise "Coverage: incomplete".${scan.previous ? ` Consult ${scan.previous} for previous coverage, reviewed IDs and continuation details.` : ''}`] : []),
    // W-787: only a sandbox reads Sentry, so the scout refreshes held proposals whose review came due.
    ...(recheck.length ? [`6. Re-check these held scout proposals (their hold waits on Sentry reach): ${recheck.join('; ')}. For each, read its issue's users and events over the last 14 days and its last seen, and post a progress note on that W-n (not this record) saying the counts and whether they grew since the last count in its notes. Same bin/obs reads as above.`] : []),
  ].join('\n');
}

// Give each project and search pass its own watermark. A failed or partial scan is an attempt, never a watermark.
function nextScan(scouts, sc, now, occupied) {
  const hour = 3600000, time = Date.parse(now), end = new Date(Math.floor(time / hour) * hour).toISOString();
  const oldest = new Date(Date.parse(end) - 14 * 24 * hour).toISOString();
  const finishedAt = w => w.completion?.at || w.updatedAt;
  const choices = [];
  for (const pass of ['enterprise', 'other']) for (const project of sc.projects) {
    if (occupied.has(project) || (pass === 'enterprise' && !(sc.enterprise?.projects ?? sc.projects).includes(project))) continue;
    const history = scouts.filter(w => w.source?.scan?.project === project && w.source.scan.pass === pass && w.assignments?.length)
      .sort((a, b) => finishedAt(b).localeCompare(finishedAt(a)) || Number(b.id.slice(2)) - Number(a.id.slice(2)));
    const last = history[0];
    const covered = history.find(w => w.phase === 'done' && /^Coverage: complete[.;]?(?:\s|$)/i.test(w.completion?.evidence || ''));
    if (last?.source.scan.end >= end) continue;
    // W-1407: a window still incomplete after maxRetries reruns has a gap a rerun can't close; its end becomes the watermark.
    const same = w => w.source.scan.start === last.source.scan.start && w.source.scan.end === last.source.scan.end;
    const spent = last && last !== covered && history.filter(same).length > (sc.maxRetries ?? 2);
    const retry = last && last !== covered && !spent;
    if (retry && time - Date.parse(finishedAt(last)) < (sc.retryHours ?? 6) * hour) continue;
    const mark = spent ? last.source.scan.end : covered?.source.scan.end;
    const start = mark > oldest ? mark : oldest;
    const bounds = retry ? { start: last.source.scan.start, end: last.source.scan.end } : { start, end };
    choices.push({ project, pass, ...bounds, ...(last && { previous: last.id }), attempted: last?.source.scan.end || '' });
  }
  // Finish unsearched scopes first; ties retain the enterprise-first project order.
  choices.sort((a, b) => a.attempted.localeCompare(b.attempted));
  if (!choices.length) return null;
  const { attempted, ...scan } = choices[0];
  return scan;
}

/** W-787: open scout proposals whose review hold is due by today, each as "W-n (Sentry ids)". */
export function recheckDue(works, scoutIds, now, projects) {
  const today = String(now).slice(0, 10);
  return works.filter(w => scoutIds.has(w.proposedFrom) && !TERMINAL.includes(w.phase) && (w.externalDeps || []).some(d => d.review?.by && d.review.by <= today))
    .map(w => `${w.id} (${[...new Set(sentryIds(textOf(w), projects))].join(', ') || 'Sentry link on the record'})`);
}

/**
 * @param plan this tick's autoDispatchPlan @param cfg {supervisors, drain, scout: {projects, maxProposals, retryHours, maxUntriaged}}
 * @returns {to, create} for the record to create, or {reason} why no scout runs now
 */
export function scoutPlan(works, plan, cfg, now) {
  const sc = cfg.scout;
  if (!sc) return { reason: 'no scout config' };
  const scouts = works.filter(w => w.kind === 'scout');
  const open = scouts.filter(w => !TERMINAL.includes(w.phase));
  // W-786: a scout no stream ever started (W-664 sat unacked 11 days) gives way to a fresh one.
  const staleMs = (sc.staleHours ?? 6) * 3600000;
  const stale = open.find(w => !w.assignments?.length && Date.parse(now) - Date.parse(w.createdAt) >= staleMs && !plan.some(p => p.id === w.id && p.action));
  if (stale) return { reason: `${stale.id} expired`, expire: { kind: 'event', target: stale.id, payload: { type: 'withdraw', note: `No stream started this scout within ${staleMs / 3600000} hours; the next free stream gets a fresh one (W-786).` } } };
  // Legacy and supervised scouts can cover every configured project.
  const unscoped = open.find(w => !w.source?.scan?.project);
  if (unscoped) return { reason: `${unscoped.id} is open` };
  const ids = new Set(scouts.map(w => w.id));
  // Only proposals nobody has triaged yet: one the factory lead triaged into intake has had its look (W-577).
  const untriaged = works.filter(w => ids.has(w.proposedFrom) && ['intake', 'proposed'].includes(w.phase) && !w.triage).length;
  if (untriaged >= sc.maxUntriaged) return { reason: `${untriaged} scout proposals wait for triage` };
  // canTake with no repo: a built-rails job, so host streams never scout.
  const busy = busyStreams(works, cfg);
  for (const w of open) busy.set(w.stream || w.owner, w.id);
  for (const p of plan) if (p.action && p.to) busy.set(p.to, p.id);
  const to = Object.keys(cfg.supervisors).find(l => !busy.has(l) && canTake({}, l, cfg.supervisors));
  if (!to) return { reason: 'no free sbx stream' };
  const scan = nextScan(scouts.filter(w => TERMINAL.includes(w.phase)), sc, now, new Set(open.map(w => w.source.scan.project)));
  if (!scan) return { reason: 'no new scout window or retry due' };
  // Reach reviews have their own cadence. Keep their existing six-hour spacing as the individual searches get shorter.
  const recentReview = scouts.some(w => w.source?.reachReview && (!TERMINAL.includes(w.phase) || (w.assignments?.length && Date.parse(now) - Date.parse(w.completion?.at || w.updatedAt) < 6 * 3600000)));
  const recheck = recentReview ? [] : recheckDue(works, ids, now, sc.projects);
  const previous = scan.previous || scouts.filter(w => !w.source?.scan && w.assignments?.length).at(-1)?.id;
  if (previous) scan.previous = previous;
  return { to, create: { title: `Sentry scout ${scan.project} (${scan.pass}) through ${scan.end}`, objective: scoutBrief(sc, sentryCited(works, sc.projects), recheck, scan),
    kind: 'scout', repo: DEFAULT_REPO, owner: to, phase: 'ready', priority: 4, source: { type: 'agent', by: 'factory (scout)', scan, ...(recheck.length && { reachReview: true }) } } };
}
