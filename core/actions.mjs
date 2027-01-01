import { QUESTION_ID } from './questions.mjs';
// The factory actions (capabilities.mjs) as log commands. Each action yields only its own command kinds and event types,
// so a role granted `progress` can't send an `await_approval` by naming it.
import { DEFAULT_REPO } from './work.mjs';
const fail = msg => { throw new Error(msg); };
// Phase 4: why an accepted finding stands, so the scorecard can count false positives and dismissed escapes.
export const ACCEPTED_AS = ['not-a-bug', 'wont-fix'];
const TYPED_WAIT = /^((?:TB|DQ|SO)-\d+|W-\d+|#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)$/, ACTORS = ['alex', 'other'];
export const PROPOSAL_FIELDS = ['prompted', 'addresses', 'whyThisFix', 'since', 'customerImpact', 'duplicateSearch'];
// Alex 12-03 (W-782): "the entire category of 'Who will do X' is a category of decision you agents just dont need to think about."
// Who performs a task is never his question; who may see or use something (a product rule) still is.
const WHO_DOES = /\bwho\s+(?:(?:will|should|would|is going to|needs to)\s+)?(?:do|does|run|runs|create|creates|review|reviews|deploy|deploys|hold|holds|own|owns|handle|handles|perform|performs|drive|drives|set up|sets up|build|builds|write|writes|test|tests|sign off|signs off|maintain|maintains|administer|administers)\b/i;
const WHO_DOES_NO = "Who does a task is never a question for Alex (Alex 12-03: \"the entire category of 'Who will do X' is a category of decision you agents just dont need to think about\"). Leave it to whoever picks up the task (a prod step: the prod-access developer on support that week) and write that in the plan or brief; ask only what the work itself needs decided.";
const ev = (target, payload) => ({ kind: 'event', target, payload });
const need = (args, ...keys) => { for (const k of keys) if (args[k] === undefined || args[k] === '') fail(`Missing "${k}".`); };

const BUILD = {
  ack: a => {
    need(a, 'ref');
    if (QUESTION_ID.test(a.ref)) return [{ kind: 'question_ack', target: a.ref, payload: { outcome: a.outcome, note: a.note } }];
    if (/^M-\d+$/.test(a.ref)) return [{ kind: 'ack_message', target: a.ref, payload: { outcome: a.outcome } }];
    const [w, r] = a.ref.split('/');
    return [ev(w, { type: 'ack', requestId: r, outcome: a.outcome || 'received', note: a.note, by: a.by })];
  },
  // A named branch is kept on the record, so the worker's PR joins it instead of becoming a record (W-180).
  assign: ({ work, branch, ...a }) => { need({ work, ...a }, 'work', 'assignmentId', 'kind', 'status'); return [...branchLink(work, branch), ev(work, { ...a, type: 'assign' })]; },
  progress: a => {
    need(a, 'work'); if (a.discovery) need(a, 'text');
    if (a.discovery && (typeof a.discovery !== 'string' || /^\s*(true|false|yes|no)\s*$/i.test(a.discovery))) fail('discovery is the new record\'s title, one line of text (not a flag); text is its objective.');
    // A wait on prose states whose action it is; a typed reference (question, record, PR) already says (W-317).
    // A Teamwork task proposal is a receipt for the work, not permission to do it (Alex, 11-11): nothing waits on one.
    if (/\bNT-\d+\b/.test(String(a.waitingOn || ''))) fail(`A task proposal (${String(a.waitingOn).match(/NT-\d+/)[0]}) is a receipt for the work, not a blocker: keep working and don't wait on it.`);
    const freeText = a.waitingOn && a.waitingOn !== 'clear' && !TYPED_WAIT.test(String(a.waitingOn).trim());
    if ((a.actor !== undefined && !ACTORS.includes(a.actor)) || (freeText && !a.actor)) fail(`A wait on "${a.waitingOn}" needs actor: "alex" or "other" (or wait on a DQ-n, W-n or PR instead).`);
    const actor = a.actor ? { actor: a.actor } : {};
    return [...branchLink(a.work, a.branch), ev(a.work, a.assignmentId ? { type: 'progress', assignmentId: a.assignmentId, expectedVersion: a.expectedVersion, stage: a.stage, waitingOn: a.waitingOn, text: a.text, ...(a.owner && { owner: a.owner }), ...actor } : a.discovery ? (a.inScope ? { type: 'discovery', inScope: true, text: a.text ? `${a.discovery}: ${a.text}` : a.discovery } : { type: 'discovery', text: a.discovery, objective: a.text }) : a.waitingOn === 'clear' ? { type: 'wait', clear: true, evidence: a.text } : a.waitingOn ? { type: 'wait', who: a.waitingOn, what: a.text || 'parked', evidence: a.text || a.waitingOn, ...actor } : { type: 'note', text: a.text })];
  },
  reopen: a => { need(a, 'work', 'note'); return [ev(a.work, { type: 'reopen_support', note: a.note })]; },
  done: a => {
    need(a, 'work');
    // A PR Alex replaced (W-371: hotfix to production) is unlinked first, so the record still carries one PR.
    const swap = a.pr && a.replacesPr ? [{ kind: 'update', target: a.work, payload: { links: { pr: null } } }] : [];
    const link = a.pr ? [...swap, { kind: 'update', target: a.work, payload: { links: { pr: a.pr } } }] : [];
    return [...link, ev(a.work, a.assignmentId
      ? { type: 'assignment_done', assignmentId: a.assignmentId, expectedVersion: a.expectedVersion, head: a.head, ...(a.noChange ? { noChange: a.noChange } : {}), ...(a.support && { support: true }), ...(a.awaitsGo && { awaitsGo: true }) }
      : { type: 'implementation_done', head: a.head })];
  },
  review: a => { need(a, 'work', 'head', 'result'); return [ev(a.work, { type: 'review', head: a.head, from: a.from, result: a.result, by: a.by, link: a.link, findings: a.findings })]; },
  await_approval: a => { need(a, 'work'); return [ev(a.work, { type: 'await_approval', head: a.head, evidence: a.evidence, waiver: a.waiver })]; },
  // `withdraw: TB-n` closes a question the caller asked (W-274); `amend: TB-n` adds a note to an open one.
  // Before asking Alex, check "What Would Benny Do?" (Alex, 11-09); the question carries what was checked.
  ask: a => (!a.amend && !a.withdraw && WHO_DOES.test(String(a.title || '')) && fail(WHO_DOES_NO)) || a.amend ? (need(a, 'note'), [{ kind: 'question_amend', target: a.amend, payload: { note: a.note } }]) : a.withdraw ? (need(a, 'note'), [{ kind: 'question_close', target: a.withdraw, payload: { note: `Withdrawn by its asker: ${a.note}` } }]) : (a.wwbd || fail('Missing "wwbd": quote the passage of ~/Code/plans/standards/WWBD.md you checked and why it doesn\'t settle this, or say "no passage applies". If a passage settles it, act on it instead of asking.'), [{ kind: 'ask', payload: { wwbd: a.wwbd, title: a.title, options: a.options, recommend: a.recommend, work: a.work, promptedBy: a.promptedBy, why: a.why, ac: a.ac, recommendWhy: a.recommendWhy, item: a.item, threadId: a.threadId, audience: a.audience, tag: a.tag, checkpoint: a.checkpoint, details: a.details, head: a.head, covers: a.covers, ...(a.checkpoint && { series: 'SO' }) } }]),
  answer: a => { need(a, 'id'); return [{ kind: 'answer', target: a.id, payload: { choice: a.choice, note: a.note, ...(a.contradicts && { contradicts: a.contradicts, quote: a.quote || null, priorShown: a.priorShown || null }) } }, ...(a.contradicts || []).filter(r => /^TB-\d+$/.test(r)).map(r => ({ kind: 'question_supersede', target: r, payload: { by: a.id } }))]; },
  route: a => {
    need(a, 'id', 'to');
    return [{ kind: 'route', target: a.id, payload: { to: a.to, note: a.note } }, ...(a.setOwnerOf ? [setOwner({ work: a.setOwnerOf, owner: a.to })] : [])];
  },
  // A created record's source is the seat that created it; pollers' sources come only from observe_source.
  // Correlation and ownership (aliases, PR links, owner, parent) come only from their own commands, which check them.
  create: a => {
    if (a.alexAsked !== undefined && !String(a.alexAsked).trim()) fail('alexAsked quotes Alex\'s request, with when he said it.');
    const { pr, branch, ...links } = a.links || {};
    const keep = Object.fromEntries(['title', 'objective', 'kind', 'repo', 'priority', 'criteria', 'deps', 'model', 'effort', 'alexAsked'].filter(k => a[k] !== undefined).map(k => [k, a[k]]));
    return [{ kind: 'create', payload: { ...keep, links, source: { type: 'agent', by: a.by }, ...(a.phase === 'proposed' ? { phase: 'proposed' } : {}) } }];
  },
  set_owner: a => { need(a, 'work', 'owner'); return [setOwner(a)]; },
  // Alex's "priority": priority 1 cuts in line behind running work; clearing it returns the default, 3.
  prioritize: a => { need(a, 'work'); return [{ kind: 'update', target: a.work, payload: { priority: a.on === false ? 3 : 1 } }]; },
  // Triage (Alex, 11-04; was V1's triage runs): an intake record is ready to queue, needs clarifying, or stays in intake.
  triage: a => {
    need(a, 'work', 'bucket');
    // close: a record already judged finished (11-09: duplicates and won't-builds piled up in intake).
    if (a.bucket === 'close') {
      const why = { duplicate: 'Duplicate', 'wont-build': "Won't build", 'no-code': 'No code to write' }[a.reason] || fail('Closing needs a reason: duplicate, wont-build or no-code.');
      need(a, 'note');
      // Another author's open PR that already carries the fix closes a proposal too (W-460, Alex 11-12): its URL, and the matching diff line in note.
      if (a.reason === 'duplicate' && !/^W-\d+$|^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(a.of || '')) fail('A duplicate names what it duplicates in "of": a W-n or a PR URL.');
      return [ev(a.work, { type: 'withdraw', note: `${why}${a.of ? ` of ${a.of}` : ''}: ${a.note}`, ...(a.reason === 'duplicate' && /^W-/.test(a.of) && { duplicateOf: a.of }) })];
    }
    if (!['ready', 'clarify', 'intake'].includes(a.bucket)) fail('Triage a record ready, clarify, intake or close.');
    // W-292: a hold "until #N merges" is structured, so the poller can release it.
    const prs = a.untilMerged ? String(a.untilMerged).split(/[\s,]+/).filter(Boolean) : [];
    if (prs.some(p => !/^#\d+$|^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(p))) fail('untilMerged takes PRs as #N or PR URLs.');
    // The breakdown Alex reads before approving a new PR (11-09).
    const missing = a.proposal ? PROPOSAL_FIELDS.filter(k => !String(a.proposal[k] || '').trim()) : [];
    if (missing.length) fail(`A new-PR breakdown needs ${missing.join(', ')}.`);
    const proposal = a.proposal ? [ev(a.work, { type: 'proposal', ...Object.fromEntries(PROPOSAL_FIELDS.map(k => [k, String(a.proposal[k]).trim()])) })] : [];
    // A hold on a question (Alex, 11-09) shows on his list and releases when he answers.
    const questions = a.untilAnswered ? String(a.untilAnswered).split(/[\s,]+/).filter(Boolean) : [];
    if (questions.some(q => !QUESTION_ID.test(q))) fail('untilAnswered takes questions as DQ-n (or an older TB-n) or SO-n.');
    // A hold with no release condition has a review date and a reviewer, or names who it is deferred to (W-317).
    if (a.reviewBy && !/^\d{4}-\d{2}-\d{2}$/.test(a.reviewBy)) fail('reviewBy takes a date, YYYY-MM-DD.');
    if (a.reviewBy && !a.reviewer) fail('reviewBy needs a reviewer: the seat that reviews the hold on that date.');
    const holds = [...(prs.length ? [{ prs }] : []), ...(questions.length ? [{ questions }] : []), ...(a.reviewBy ? [{ review: { by: a.reviewBy, reviewer: a.reviewer } }] : []), ...(a.deferredTo ? [{ deferred: String(a.deferredTo) }] : [])];
    // A support task that didn't come through the Teamwork poller is marked here (W-353).
    if (a.support === false && !String(a.quote || '').trim()) fail('support: false clears a support mark only on Alex\'s word: quote him (W-715).');
    // "default" puts the worker back on its usual model or effort (deep-model, Alex 11-11).
    // A record made from Alex's own request carries his words and skips New PRs (W-423).
    if (a.alexAsked !== undefined && !String(a.alexAsked).trim()) fail('alexAsked quotes Alex\'s request, with when he said it.');
    const asked = a.alexAsked ? [{ kind: 'update', target: a.work, payload: { alexAsked: String(a.alexAsked).trim().slice(0, 1000) } }] : [];
    const tuning = Object.fromEntries(['model', 'effort'].filter(k => a[k] !== undefined).map(k => [k, a[k] === 'default' ? null : a[k]]));
    // The record tracking a check red on main (W-510): PRs failing that check inherit it while this record is open.
    const tracks = a.tracksCheck ? [{ kind: 'update', target: a.work, payload: { addAliases: [`ci:${a.repo || DEFAULT_REPO}:${String(a.tracksCheck).trim()}`] } }] : [];
    if (a.title !== undefined && !String(a.title).trim()) fail('title, when given, is the record\'s new title.');
    const retitle = a.title ? [{ kind: 'update', target: a.work, payload: { title: String(a.title).trim() } }] : [];
    return [...retitle, ...tracks, ...(a.repo ? [{ kind: 'update', target: a.work, payload: { repo: a.repo } }] : []), ...(Object.keys(tuning).length ? [{ kind: 'update', target: a.work, payload: tuning }] : []), ...asked, ...(typeof a.support === 'boolean' ? [{ kind: 'update', target: a.work, payload: { support: a.support } }] : []), ...(typeof a.designCheck === 'boolean' ? [{ kind: 'update', target: a.work, payload: { designCheck: a.designCheck } }] : []), { kind: 'sync_intake', target: a.work, payload: { bucket: a.bucket, note: a.note } }, ...(a.releaseHold ? [ev(a.work, { type: 'hold_released', text: String(a.releaseHold) })] : []), ...holds.map(h => ev(a.work, { type: 'hold', ...h })), ...(a.carriesOut ? [ev(a.work, { type: 'carries_out', question: String(a.carriesOut) })] : []), ...proposal];
  },
  // A complete request, so the dashboard's Resolve button can act on GitHub with no agent in the loop.
  // A new Teamwork task waits for Alex's click on the dashboard (W-382); the factory creates it, never a seat.
  // Alex's go on a New PR, entered by local-head from his words in chat (W-425); same effect as his dashboard click.
  approve_pr: a => {
    need(a, 'work', 'decision', 'quote');
    const said = `"${String(a.quote).trim()}"${String(a.note || '').trim() ? `. Note: ${String(a.note).trim()}` : ''}`;
    if (a.decision === 'approve') return [ev(a.work, { type: 'pr_approved' }), ev(a.work, { type: 'note', text: `Alex approved (via local-head): ${said}` })];
    if (a.decision === 'decline') return [ev(a.work, { type: 'withdraw', note: `Alex declined (via local-head): ${said}` })];
    fail('decision is approve or decline.');
  },
  // W-572: hold a record's PR from auto-merge (waiting on product's answer) without holding its work.
  merge_hold: a => { need(a, 'work', 'why'); return [ev(a.work, { type: 'merge_hold', why: a.why, release: !!a.release, draft: !!a.draft })]; },
  // The deliverable inbox (Alex 11-18): a report for a record, kept by the factory; archived when it no longer matters.
  deliver: a => { need(a, 'work', 'title', 'text'); return [{ kind: 'deliverable', payload: { work: a.work, title: a.title, text: a.text } }]; },
  archive_deliverable: a => { need(a, 'id'); return [{ kind: 'deliverable_archive', target: a.id, payload: { note: a.note || null, unarchive: !!a.unarchive } }]; },
  // AWS read access for a sandbox waits for Alex's click on the dashboard (W-420); the factory runs the script, never a seat.
  request_aws: a => [{ kind: 'aws_request', payload: { work: a.work, sandbox: a.sandbox, why: a.why } }],
  propose_task: a => [{ kind: 'task_request', payload: { work: a.work, name: a.name, description: a.description, tasklistId: a.tasklistId, parentTaskId: a.parentTaskId, assigneeUserId: a.assigneeUserId, why: a.why } }],
  resolve_thread: a => [{ kind: 'thread_request', payload: { work: a.work, threadId: a.threadId, url: a.url, reviewer: a.reviewer, ask: a.ask, resolution: a.resolution, fixSha: a.fixSha, fixFiles: a.fixFiles } }],
  // Repair (factory developer): a poller's duplicate record folds into the record that carries the work.
  absorb: a => { need(a, 'work', 'into'); return [ev(a.work, { type: 'absorb', into: a.into })]; },
  // Two records that are one piece of work (a follow-up filed beside a PR's record): merge-close treats them together.
  relate: a => { need(a, 'work', 'to', 'note'); return [ev(a.work, { type: 'relate', to: a.to, kind: 'same-work', evidence: a.note })]; },
  cancel: a => { need(a, 'work', 'assignmentId', 'evidence'); return [ev(a.work, { type: 'cancel_assignment', assignmentId: a.assignmentId, expectedVersion: a.expectedVersion, evidence: a.evidence })]; },
  settle_finding: a => { need(a, 'work', 'findingId', 'status', 'note'); if (!['resolved', 'accepted', 'held'].includes(a.status)) fail('A finding is settled as resolved or accepted, or held on an open question (waitingOn TB-n).'); if (a.acceptedAs && !(a.status === 'accepted' && ACCEPTED_AS.includes(a.acceptedAs))) fail(`acceptedAs goes with accepted only: ${ACCEPTED_AS.join(' or ')}.`); return [ev(a.work, { type: 'finding', findingId: a.findingId, status: a.status, note: a.note, ...(a.status === 'held' ? { waitingOn: a.waitingOn } : {}), ...(a.status === 'accepted' && a.rerun ? { rerun: String(a.rerun).trim() } : {}), ...(a.acceptedAs ? { acceptedAs: a.acceptedAs } : {}) })]; },
  withdraw: a => { need(a, 'work', 'note'); return [ev(a.work, { type: 'withdraw', note: a.note })]; },
  drop: a => { need(a, 'work', 'alexAsked'); return [ev(a.work, { type: 'drop', alexAsked: a.alexAsked, note: a.note })]; },
  resolve: a => { need(a, 'work', 'note'); return [ev(a.work, { type: 'resolve', note: a.note })]; },
  verify: a => { need(a, 'id', 'note'); return [{ kind: 'question_verify', target: a.id, payload: { keep: a.keep !== false, note: a.note } }]; },
  message: a => { need(a, 'to', 'text'); return [{ kind: 'message', payload: { to: a.to, work: a.work, about: a.about, text: a.text } }]; },
};
const branchLink = (work, branch) => branch ? [{ kind: 'update', target: work, payload: { links: { branch: String(branch).trim() } } }] : [];
// Owner and stream move together, so routing never sees one without the other.
function setOwner(a) { return { kind: 'update', target: a.work, payload: { owner: a.owner, stream: a.owner, ...(a.pin ? { streamPin: { by: a.pin } } : {}) } }; }

/** The log commands one action stands for. */
export function commandsFor(action, args = {}) {
  const cmds = (BUILD[action] || fail(`"${action}" can't be written; it is read-only or unknown.`))(args);
  // A retried call carries the same eventId, so each of its commands is applied once.
  return args.eventId ? cmds.map((c, i) => ({ ...c, eventId: `${args.eventId}#${i}` })) : cmds;
}
