// Alex's support checkpoints (W-677): a support record moves past intake, root cause, ready and deploy only on his sign-off.
// Each checkpoint is an ask on the record; prod data is an exception he sends on himself (a prod-read ask), never routine.
import { createHash } from 'node:crypto';
import { sameSha, targetsProduction, isHotfixBranch, hotfixRepo } from './work.mjs';

const fail = msg => { throw new Error(msg); };

/** What each checkpoint ask must carry, as plain sentences the asker writes. */
export const CHECKPOINTS = {
  intake: { threadRead: 'the whole Teamwork thread read: description, every comment, the attachments named', facts: "the customer's stated facts, each a constraint the diagnosis must fit", hypothesis: "support's hunch, the first hypothesis to rule in or out (or \"none given\")" },
  'root-cause': { cause: 'the suspected cause, one sentence', evidence: "the evidence: code path with file:line, and what the customer's own reports and screenshots show. A fixture or spec we wrote is never proof of the customer's cause", unverified: 'what could not be verified without production data', alternatives: 'the other causes ruled out, and how', prodValues: 'values only production knows that the fix needs (which record, link, mode, field id, tenant setting): each becomes a named argument of a one-off task the deploying prod-access developer fills in: validated, dry run first, safe to run twice, and named with where to find it and the exact command in the PR rollout (W-689). "none" if the fix needs none' },
  ready: {},
  confirmed: { evidence: "who confirmed the customer's case is fixed after deploy (support or the customer on the task, or a prod-access dev), with the link" },
  'prod-read': { snippet: 'the exact read-only console snippet or SQL', meanings: 'what each possible result would mean for the diagnosis', for: 'who runs it: the prod-access developer on support this week' },
};

// Phase 5 (Alex 12-09): two routine sign-offs, understanding (intake) and proposed solution (root cause with the fix), and a
// proposed resolution before acting on feedback. A dashboard toggle; off, the W-677 checkpoints above stand.
export const TWO_GATES = 'supportTwoGates';
export const twoGates = state => state?.toggles?.[TWO_GATES]?.enabled === true;
export const TWO_GATE_CHECKPOINTS = (({ ready, ...rest }) => ({ ...rest,
  'root-cause': { ...rest['root-cause'], proposal: 'the proposed fix: what changes and where, and the spec that will pin the failure' },
  resolution: { feedback: 'the feedback, quoted, with its link (PR review, thread, comment or Teamwork comment)', proposal: 'the proposed resolution: the change, or the reply, and why' } }))(CHECKPOINTS);
export const checkpointsOf = state => twoGates(state) ? TWO_GATE_CHECKPOINTS : CHECKPOINTS;
/** People's feedback on the PR (not CI, conflicts or bot threads): what a resolution sign-off covers. */
export const feedbackFindings = w => (w?.findings || []).filter(f => f.status === 'open' && (['changes_requested', 'comments'].includes(f.source?.type) || (f.source?.type === 'threads' && f.source.human)));
/** Open feedback findings no signed resolution covers yet. */
export const unresolvedFeedback = (state, id) => {
  const covered = new Set(Object.values(state.questions || {}).filter(q => q.work === id && q.checkpoint === 'resolution' && q.status === 'answered' && q.answer?.choice === 'a').flatMap(q => q.covers || []));
  return feedbackFindings(state.work?.[id]).map(f => f.id).filter(f => !covered.has(f));
};

/** The answer keys every checkpoint ask has; only "a" passes it. */
export const checkpointOptions = cp => cp === 'prod-read'
  ? [{ key: 'a', text: "Sent to the prod-access developer; the result is in Alex's note" }, { key: 'b', text: "Don't send it" }]
  : [{ key: 'a', text: 'Signed off' }, { key: 'b', text: 'Send it back' }];

/** The checkpoint part of an ask's payload, validated; null for an ordinary question. */
/** Alex 10-14 (memory hotfix-branch-off-production), 12-04 on #9176: every support PR is a hotfix. */
export const HOTFIX_RULE = 'every support PR is a hotfix: branch off origin/production, PR base production, title starting "Hotfix:", and no matching main PR (Alex, 10-14 and 12-04)';
/** W-797: why a support PR whose GitHub base isn't production can't go ready, or null. */
export const hotfixBaseProblem = (pr, base) => base && !targetsProduction(base) ? `${pr} targets ${base}, but ${HOTFIX_RULE}. Re-cut it before its ready checkpoint.` : null;

export function checkpointAsk(a, w, { base = null, set = CHECKPOINTS } = {}) {
  if (!a.checkpoint) return null;
  if (a.checkpoint === 'ready' && set === TWO_GATE_CHECKPOINTS) fail('Alex signs off two things on support work, the understanding (intake) and the proposed solution (root-cause): a support PR has no ready checkpoint (Phase 5, Alex 12-09).');
  const need = set[a.checkpoint] || fail(`checkpoint is one of ${Object.keys(set).join(', ')}.`);
  if (!w) fail('A checkpoint is asked on a support record: give work.');
  if (a.audience || a.threadId) fail('A checkpoint goes to Alex only: no audience or threadId, nothing is posted outside the factory.');
  // A seat may send a detail as a list or an object: it is kept readable, never "[object Object]" (W-681).
  const text = v => typeof v === 'string' ? v.trim() : v == null ? '' : JSON.stringify(v, null, 2).replace(/^(\{\}|\[\]|null)$/, '');
  const details = a.details || {};
  const missing = Object.keys(need).filter(k => !text(details[k]));
  if (missing.length) fail(`A ${a.checkpoint} checkpoint needs details: ${missing.map(k => `${k} (${need[k]})`).join('; ')}.`);
  if (a.checkpoint === 'ready' && !w.head) fail('A ready checkpoint is asked on a PR head; this record has none yet.');
  if (a.checkpoint === 'ready' && hotfixRepo(w) && hotfixBaseProblem(w.links?.pr, base)) fail(hotfixBaseProblem(w.links?.pr, base));
  if (a.checkpoint === 'confirmed' && w.production?.on === false) fail(`${w.id} merged but isn't on production (${w.production.prs.filter(p => !p.on).map(p => `${p.url} into ${p.base}`).join(', ')}): the customer can't have the fix yet. Get it onto production first (W-800).`);
  return { checkpoint: a.checkpoint, details: Object.fromEntries(Object.keys(need).map(k => [k, text(details[k]).slice(0, 4000)])), ...(a.checkpoint === 'ready' && { head: w.head }), ...(a.checkpoint === 'resolution' && { covers: feedbackFindings(w).map(f => f.id) }) };
}

/** True once Alex signed off this checkpoint on the record (a ready one at that head); a withdrawn, superseded or sent-back one never counts. */
export const signedOff = (state, id, cp, { head } = {}) => Object.values(state.questions || {}).some(q =>
  q.work === id && q.checkpoint === cp && q.status === 'answered' && q.answer?.choice === 'a' && (!head || sameSha(q.head, head)))
  // W-800: a production backport carries an already diagnosed fix: its intake and root cause are the original's.
  || (['intake', 'root-cause'].includes(cp) && !!state.work?.[id]?.backportOf && signedOff(state, state.work[id].backportOf, cp));

/** W-800: the branch every support record builds on, set by the factory at dispatch. */
export const hotfixBranch = w => `hotfix/${w.id.toLowerCase()}`;
/** W-800: the update a support record's first dispatch carries, naming its hotfix branch; none once it has a hotfix branch or a PR. */
export const hotfixStamp = (support, w) => support && hotfixRepo(w) && !isHotfixBranch(w.links?.branch) && !w.links?.pr ? [{ kind: 'update', target: w.id, payload: { links: { branch: hotfixBranch(w) } } }] : [];

/** W-800: the record that carries a merged-off-production support fix to production. Pure. */
export function backportCreate(w, pr, { two = false } = {}) {
  const n = String(pr.url).split('/pull/')[1];
  return { title: `Hotfix: backport ${w.id} (#${n}) to production`, kind: 'build', repo: w.repo || 'built-rails', parent: w.id, backportOf: w.id, backportPr: pr.url, phase: 'ready', priority: 1,
    links: { branch: `hotfix/${w.id.toLowerCase()}-backport` }, source: { type: 'agent', by: 'factory (production)' },
    objective: [`${w.id}'s fix ${pr.url} merged into ${pr.base}, so the customer does not have it: ${HOTFIX_RULE}.`,
      `Branch hotfix/${w.id.toLowerCase()}-backport off origin/production, cherry-pick the PR's own commits (${(pr.recentCommits || []).join(', ') || 'see the PR'}; skip merges from ${pr.base}), resolve conflicts against production's code, run the touched specs, and open the PR with base production and a "Hotfix:" title. No new main PR: production merges back into main.`,
      two ? `Intake and root cause are ${w.id}'s, already signed off: this backport asks Alex nothing.` : `Intake and root cause are ${w.id}'s, already signed off; only the ready checkpoint is asked here, at this PR's head.`].join('\n') };
}

/** The checkpoints Alex signs before this one, in his order: intake, root cause, then ready. */
export const BEFORE = { 'root-cause': ['intake'], ready: ['intake', 'root-cause'], resolution: ['intake', 'root-cause'] };

/** W-685: the thread snapshot a supervisor hands its worker, and what the intake sign-off must cover. */
export function threadSnapshot(w, t) {
  const omitted = t.total > t.comments.length ? `\n\n**${t.total - t.comments.length} older comment(s) were not returned by the API.**` : '';
  const text = [`# ${w.id}: Teamwork task ${t.id} thread`, `${t.name}`, '', '## Description', t.description || '(empty)', '',
    `## Attachments named`, t.attachments.length ? t.attachments.map(a => `- ${a}`).join('\n') : '(none listed)', '',
    `## Comments (${t.comments.length}, oldest first)`, ...t.comments.map(c => `### Comment ${c.id} (${c.at}, user ${c.by})\n${c.body}`)].join('\n') + omitted;
  return { text, commentIds: t.comments.map(c => c.id), total: t.total, hash: createHash('sha1').update(text).digest('hex').slice(0, 12) };
}

/** The snapshot's comment ids an intake's threadRead doesn't name. */
export const unreadComments = (thread, threadRead) => (thread?.commentIds || []).filter(id => !String(threadRead || '').includes(id));

// W-783 (Alex 12-03): an answer can land on the Teamwork thread with no code (a client-side cause, an admin step, "resolved").
// New comments since the factory's last read go to a seat that can judge them: the stream running a job on the record,
// else the factory lead. Only a comment that settles the case reaches Alex, as one close-or-keep question.
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
export function threadNews(w, t, prev, { stream = null, lead, two = false }) {
  if (!prev?.commentIds) return null;
  const fresh = (t.comments || []).filter(c => !prev.commentIds.includes(c.id));
  if (!fresh.length) return null;
  const live = (w.assignments || []).some(a => ['started', 'blocked'].includes(a.status));
  const to = live && stream ? stream : lead;
  const settle = `If they settle the case (a cause outside Built's code, a fix needing no code such as an admin step, or someone saying it's resolved), file one ask on ${w.id} for Alex: "Close ${w.id} as resolved without code?", quoting the comment, options a) close it, b) keep working. Otherwise nothing to do.`;
  if (w.phase === 'done') return { to: lead, key: `${w.id}/${fresh.at(-1).id}`, text: `[software factory, automated, not Alex] ${w.id} (support, merged and done, watched until its Teamwork task is complete): ${fresh.length} new Teamwork comment(s) on task ${t.id}: ${fresh.map(c => `${c.id} (user ${c.by}): "${clip(c.body, 300)}"`).join('; ')}. Full thread: data/support-threads/${w.id}.md. If one says the fix doesn't work, file one ask on ${w.id} for Alex: "Reopen ${w.id}?", quoting it. Otherwise nothing to do.` };
  const act = two ? `Act on none of it before Alex signs off a proposed resolution: ask checkpoint resolution on ${w.id} (feedback: the comment quoted with its link; proposal: the change or reply, and why), and park any round it changes on that sign-off. ` : live ? 'Fold anything that changes the running job into it. ' : '';
  return { to, key: `${w.id}/${fresh.at(-1).id}`, text: `[software factory, automated, not Alex] ${w.id} (support): ${fresh.length} new Teamwork comment(s) on task ${t.id} since the factory last read it: ${fresh.map(c => `${c.id} (user ${c.by}): "${clip(c.body, 300)}"`).join('; ')}. Full thread: data/support-threads/${w.id}.md. ${act}${settle}` };
}
