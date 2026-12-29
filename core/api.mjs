import { projectFor, prMapFor } from '../hosts/megamap.mjs';
import { AGENT_NAME, reviewAgent, takesReview } from './agents.mjs';
// The factory's HTTP API: every write is a board action, checked against the caller's role, appended atomically.
// The caller's seat comes from the x-seat header, which the MCP server fills from its pane. ponytail: trusted because
// only local processes reach 127.0.0.1; a cloud deployment needs factory-issued seat tokens instead.
import { casesEnabled, caseOf, devLog, projectLog, replayable } from './cases.mjs';
import { scorecard, scorecardEnabled, codexSinceOf } from './outcomes.mjs';
import { refusal, isTrustedReviewSeat, ROLES, onAlexWord } from './capabilities.mjs';
import { pathsIn } from './duplicates.mjs';
import { sentryTracked } from './scout.mjs';
import { prRefUrl, PR_REF, staleWatched } from './units.mjs';
import { queueView } from '../views/queue.mjs';
import { commandsFor } from './actions.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boardView } from '../views/board.mjs';
import { reachesAlex } from './derive.mjs';
import { supportOf, prGateView, supportThreadOf, derivedCtx, FEATURE_TOGGLES, featureOn } from './store.mjs';
import { HOTFIX_RULE, checkpointAsk, checkpointOptions, signedOff, BEFORE, unreadComments, twoGates, checkpointsOf, unresolvedFeedback } from './support.mjs';
import { priorDecisions } from './decisions.mjs';
import { decideTaskRequests, STUCK_MS } from './task-requests.mjs';
import { decideAwsRequests } from './aws-access.mjs';
// W-826: where a support refusal sends a record Alex already called normal work (W-719's override).
const NOT_SUPPORT = 'If Alex said it is not support (e.g. a checkpoint answered "a normal fix"), have the factory lead clear the mark: triage support: false with his quote (W-719); every support rule then lets it go.';
import { escapes, redBefore, sameSha, redOnMainText, circleCheck, needsPrApproval, awaitsPrApproval, wouldAwaitPrApproval, DEFAULT_REPO, TERMINAL, LIVE_ASSIGNMENT, isHotfixBranch, hotfixRepo } from './work.mjs';
import { resolveThreads } from '../effects/threads.mjs';
import { toolsFor, readTool, READ_TOOLS, CHECKPOINTS_NAME, DECISIONS_NAME } from '../mcp/server.mjs';
import { DECISION_ID } from './questions.mjs';
import { validLogin, currentDev } from './escalation.mjs';

const PAGE = new URL('../views/index.html', import.meta.url), PROJECTS_PAGE = new URL('../views/projects.html', import.meta.url), QUEUE_PAGE = new URL('../views/queue.html', import.meta.url);
const VENDOR = ['marked-12.0.2.min.js', 'purify-3.1.6.min.js'];

/** The role a seat label holds; every stream supervisor label is a stream-supervisor. */
export const roleOf = (config, seat) => config.roles?.[seat] || (seat in (config.routing?.supervisors || {}) ? 'stream-supervisor'
  : Object.values(config.routing?.supervisors || {}).some(s => s.worker === seat) ? 'sbx-worker' : isTrustedReviewSeat(seat) ? 'trusted-reviewer' : null);

/**
 * @param readOnly the shadow runner serves the page and reads only; every write is refused
 * @param observed () => {units, prs} from the latest fleet and GitHub reads, for the views
 */
export function createApi({ store, config, gh = null, tw = null, awsHost = null, onMain = null, onMainFile = null, readPr = async () => null, now = () => new Date().toISOString(), readOnly = false, observed = () => ({}), artifactRoot = null, mounts = [] }) {
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const readBody = req => new Promise((ok, bad) => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) bad(new Error('Body too large.')); }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { bad(new Error('Body is not JSON.')); } }); });

  // Alex's optional note on a dashboard decision (W-423): his words, verbatim, on the record; the inbox delivers it.
  const alexNote = (work, note, what) => { if (work && String(note || '').trim()) store.append({ kind: 'event', target: work, payload: { type: 'note', text: `${what}: ${String(note).trim()}` } }, { now: now(), by: 'Alex (dashboard)' }); };

  async function act(seat, action, args) {
    const role = roleOf(config, seat);
    // Briefs name the assignment, so workers pass it (W-477); its stage stays the supervisor's to record.
    if (role === 'sbx-worker' && action === 'progress' && args.assignmentId) {
      const { assignmentId, expectedVersion, stage, waitingOn, ...rest } = args;
      // A discovery's text becomes the new record's objective: kept as sent, so an empty one is refused (W-530).
      args = rest.discovery ? rest : { ...rest, text: `${[assignmentId, stage, waitingOn && `waiting on ${waitingOn}`].filter(Boolean).join(', ')}: ${args.text || ''}`.trim() };
    }
    const why = role ? refusal(role, action, args, { seat, questions: store.state.questions }) : `"${seat || '(no seat)'}" is not a factory seat.`;
    if (why) return [403, { error: why }];
    const s = store.state, asking = action === 'ask' && !args.withdraw && !args.amend;
    // The internal review runs on config.reviewAgent (W-556), so another agent's stream never takes one up; the queue routes it (W-633).
    const sups = config.routing?.supervisors || {}, refuses = l => !takesReview(config, sups, l), who = AGENT_NAME[reviewAgent(config)];
    const [ackWork, ackReq] = action === 'ack' ? String(args.ref || '').split('/') : [];
    const reviewAck = ackReq && args.outcome !== 'declined' && s.work[ackWork]?.requests?.find(r => r.id === ackReq)?.type === 'review';
    if ((reviewAck && refuses(seat)) || (action === 'assign' && args.kind === 'review' && (refuses(args.owner) || refuses(seat))))
      return [409, { error: `An internal review runs on a ${who} stream (W-556), never on another agent's. Leave the review request unacked: the factory queue routes it to the next free ${who} stream.` }];
    // W-721: one round runs on one stream. A live round another stream holds isn't this supervisor's to start or report.
    if (role === 'stream-supervisor' && action === 'progress' && args.assignmentId) {
      const a = s.work[args.work]?.assignments?.find(x => x.id === args.assignmentId);
      const holder = a && LIVE_ASSIGNMENT.includes(a.status) && Object.keys(sups).find(k => k === a.owner || sups[k].worker === a.owner);
      // The record's own stream may take it: a resume goes there (dispatch.mjs routeOf).
      if (holder && holder !== seat && s.work[args.work].stream !== seat) return [409, { error: `${args.work}/${args.assignmentId} is ${holder}'s round (${a.owner}): one round runs on one stream. Leave it to ${holder}; if it should move, message the factory lead.` }];
    }
    // A deliverable is work delivered to Alex, never his own answer handed back (Alex 11-20, W-614).
    if (action === 'deliver') {
      const flat = t => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const restated = [...`${args.title} ${args.text}`.matchAll(/\b(TB|DQ)-?(\d+)\b/gi)].map(m => `${m[1].toUpperCase()}-${m[2]}`).map(id => ({ id, ...s.questions[id] })).find(q => q.answer
        && (/\b(decision|answer|ruling)\b/i.test(args.title) || (flat(q.answer.note).length >= 20 && flat(args.text).includes(flat(q.answer.note)))));
      if (restated) return [409, { error: `This restates Alex's answer to ${restated.id}, and a deliverable is work delivered to him (a report, findings, an artifact). Put the decision's rationale in a progress note on the record, or in the PR, docs or code it changes.` }];
    }
    // A scout's skip list is enforced, not just advised: new evidence on a tracked Sentry issue goes on its record (W-608).
    const tracked = action === 'progress' && args.discovery && s.work[args.work]?.kind === 'scout' && config.scout?.projects
      && Object.entries(sentryTracked(Object.values(s.work), config.scout.projects, `${args.discovery}\n${args.text || ''}`));
    if (tracked?.length) return [409, { error: `The factory already tracks ${tracked.map(([id, ws]) => `${id} (${ws.join(', ')})`).join('; ')}, so this isn't a new record. Add any new evidence there with progress (no discovery), and note the skip in your final report.` }];
    // A discovery split out as pre-existing must show the faulty code on origin/main, checked here (W-435: W-434's
    // "pre-existing on main" was code the PR under review introduced). Otherwise the PR under review fixes it.
    if (action === 'progress' && args.discovery && /pre-?existing|\bon (origin\/)?main\b|already (on|in) main/i.test(`${args.discovery} ${args.text || ''}`)) {
      const m = args.onMain;
      if (!m?.sha || !m?.path || !String(m?.code || '').trim()) return [409, { error: 'A discovery called pre-existing needs onMain: {sha (on origin/main), path, code (a line of the faulty code, verbatim)}. Check origin/main first; if the code only exists on the PR under review, fix it in that PR instead of splitting it out.' }];
      const repo = s.work[args.work]?.repo || DEFAULT_REPO;
      if (onMain && !(await onMain(repo, m).catch(() => false))) return [409, { error: `That code isn't on origin/main: "${m.code}" isn't in ${m.path} at ${m.sha}, or ${m.sha} isn't on origin/main. If the PR under review introduced it, fix it there.` }];
    }
    // A file the reporting record's PR added isn't on origin/main yet: a find in it is that PR's to fix (W-509).
    if (action === 'progress' && args.discovery && !args.inScope && onMainFile && (s.work[args.work]?.links?.pr || s.work[args.work]?.links?.branch)) {
      const repo = s.work[args.work]?.repo || DEFAULT_REPO;
      for (const path of pathsIn(`${args.discovery} ${args.text || ''}`)) if (!(await onMainFile(repo, path).catch(() => true)))
        return [409, { error: `${path} isn't on origin/main, so ${args.work}'s own PR added it: file this find with inScope: true on ${args.work} and fix it in that PR, not as separate work.` }];
    }
    // A message waits in an inbox until acked, so it goes only to a seat that can read and ack one (W-414).
    if (action === 'message' && !ROLES[roleOf(config, args.to)]?.includes('ack')) return [409, { error: `${args.to} can't read or ack factory messages (no factory role with ack); reach it another way.` }];
    // A thread to resolve is a resolve_thread request on the dashboard, never a TB question (Alex, 11-09).
    if (asking && /\bresolve\b[^?]*\bthreads?\b/i.test(args.title || '')) return [409, { error: 'Resolving a review thread is not a question: file it with resolve_thread (work, threadId, url, reviewer, ask, resolution) and Alex resolves it from the dashboard.' }];
    // Factual PR-description fixes go through without asking (Alex, 11-09, W-212); a scope change is still a question.
    if (asking && /\bPR[- ](body|description)\b/i.test(args.title || '')) return [409, { error: 'A factual PR-description fix (making the body true again, no scope change) is not a question: apply it yourself and put the before/after in your progress note. If it changes scope, ask with distinct wording (the decision, not the edit).' }];
    // One open question per record reaches Alex unless the asker says it's a separate decision (W-274).
    if (asking && args.work && !args.distinct) {
      const open = Object.entries(s.questions).filter(([, q]) => q.work === args.work && q.status === 'open');
      if (open.length) return [409, { error: `${args.work} already has an open question: ${open.map(([id, q]) => `${id} "${q.title}" (from ${q.from})`).join('; ')}. Add to it with ask amend: ${open[0][0]} and a note, or pass distinct: true if this is a separate decision.` }];
    }
    // Code work is done only against Benny's Definition of Done (Alex, 11-09): the worker's exit report, checked by the supervisor.
    if (action === 'done' && args.replacesPr && s.work[args.work]?.links?.pr !== args.replacesPr) return [409, { error: `replacesPr names the PR ${args.work} carries now: ${s.work[args.work]?.links?.pr || 'none'}.` }];
    const exitReport = action === 'done' && !args.noChange && s.work[args.work]?.assignments?.find(x => x.id === args.assignmentId)?.kind !== 'review';
    if (exitReport) {
      const miss = ['changed', 'proven', 'unverified', 'risk'].filter(k => !args.report?.[k]);
      if (miss.length) return [400, { error: `Record done with the worker's exit report (report: {changed, proven, unverified, risk}; missing ${miss.join(', ')}), checked against ~/Code/plans/standards/DEFINITION_OF_DONE.md "Not done if". If an item fails, brief fixes instead. "unverified" may be "nothing".` }];
    }
    // W-594: a design-checked record's implementation round finishes only with its design note delivered.
    const dw = action === 'done' && !args.noChange && s.work[args.work];
    if (dw?.designCheck && dw.assignments?.find(x => x.id === args.assignmentId)?.kind === 'implementation' && !Object.values(s.deliverables || {}).some(d => d.work === args.work && !d.archived && /^design note/i.test(d.title)))
      return [400, { error: `${args.work} is design-checked (W-594): deliver its design note first (deliver, title starting "Design note": the surfaces the restricted field reaches, where masking and the read/write rule live, where ability checks run, what non-readers see).` }];
    if (action === 'triage' && args.carriesOut && s.questions[args.carriesOut]?.answer?.supersededBy) return [409, { error: `${args.carriesOut}'s answer is superseded by ${s.questions[args.carriesOut].answer.supersededBy}: carry out that one.` }];
    if (action === 'triage' && args.carriesOut && !['answered', 'settled'].includes(s.questions[args.carriesOut]?.status)) return [409, { error: `carriesOut names a question Alex has answered; ${args.carriesOut} is ${s.questions[args.carriesOut]?.status || 'not a question'}.` }];
    // Alex's decision already has a question: a second, prose wait on him never clears when he answers (W-365: W-271).
    const asked = action === 'progress' && !args.assignmentId && args.actor === 'alex' && args.waitingOn && args.waitingOn !== 'clear'
      && Object.entries(s.questions).find(([, q]) => q.status === 'open' && q.work === args.work);
    if (asked) return [409, { error: `${args.work} already waits on Alex's ${asked[0]} ("${asked[1].title}"). Block the assignment on ${asked[0]} instead (progress stage blocked, waitingOn ${asked[0]}): it resumes when he answers.` }];
    const parking = action === 'triage' && args.bucket === 'intake' && s.work[args.work];
    const seats = [...Object.keys(config.routing?.supervisors || {}), ...Object.keys(config.roles || {}), config.boardLead?.seat || 'factory lead'];
    if (action === 'triage' && args.reviewBy && !seats.includes(args.reviewer)) return [409, { error: `reviewer must be a seat that reads its inbox: ${seats.join(', ')}.` }];
    const kept = parking && (parking.externalDeps || []).filter(d => (d.text || d.ref) !== args.releaseHold);
    if (parking && !kept.length && !parking.waitingOn && !['untilMerged', 'untilAnswered', 'reviewBy', 'deferredTo'].some(k => args[k]))
      return [409, { error: `Parking ${args.work} in intake needs what releases it: untilMerged (#N), untilAnswered (DQ-n), reviewBy (YYYY-MM-DD) with reviewer (the seat that looks again), or deferredTo (who decides, e.g. product).` }];
    // A hold on a PR that already merged would only release on the next poll, after the triage that set it (W-621).
    if (action === 'triage' && args.untilMerged && s.work[args.work]) for (const ref of String(args.untilMerged).split(/[\s,]+/).filter(Boolean)) {
      const pr = PR_REF.test(ref) ? await readPr(prRefUrl({ repo: args.repo || s.work[args.work].repo }, ref, config.githubOwner)).catch(() => null) : null;
      if (pr?.state === 'MERGED') return [409, { error: `${ref} already merged${pr.mergedAt ? ` at ${pr.mergedAt}` : ''}, so a hold on it would release at once. Check whether ${args.work} is still needed on main and triage it for that instead.` }];
    }
    // Ready into New PRs only with the breakdown Alex reads there (11-09).
    const tw = action === 'triage' && args.bucket === 'ready' && s.work[args.work];
    if (tw && !tw.proposal && !args.proposal && args.support !== true && !String(args.alexAsked || '').trim() && wouldAwaitPrApproval(prGateView(s, { ...tw, ...(args.repo ? { repo: args.repo } : {}), carriesOut: [...(tw.carriesOut || []), ...(args.carriesOut ? [args.carriesOut] : [])] }), config.prApproval)) return [409, { error: `${args.work} will wait in Alex's New PRs list, so triage it ready with a proposal: {prompted (what made the agent file it), addresses (what the PR fixes), whyThisFix (why this is the right fix), since (how long the issue has existed, with evidence), customerImpact (what changes for existing customers, or "none")}.` }];
    // W-881 (Alex 12-07, "triage should size the tasks"): a record bound for a stream is sized before it's queued.
    const sizing = tw && !(config.roles || {})[tw.owner] && ['model', 'effort'].filter(k => args[k] === undefined && !tw[k]);
    if (sizing?.length) return [409, { error: `Size ${args.work} before it's queued: set ${sizing.join(' and ')} (model sonnet for well-scoped work against a clear spec, opus for design, subtle debugging, ambiguous scope or security- and correctness-critical logic; effort low | medium | high | xhigh to match; "default" keeps the stream's own). A Codex stream runs the effort and ignores the model.` }];
    // A new PR nobody asked for starts only after Alex's dashboard click (Alex, 11-09), whoever assigns it.
    if (action === 'assign' && args.kind !== 'review' && s.work[args.work] && needsPrApproval(prGateView(s, s.work[args.work]), config.prApproval)) return [409, { error: `${args.work} would open a new PR that no Teamwork task asked for: it waits for Alex's go on the dashboard (New PRs). Don't ask it as a question.` }];
    if (action === 'settle_finding' && !scorecardEnabled(config)) delete args.acceptedAs;
    // W-883: accepting a red CI finding without a fix is a flake verdict unless it says "red on main", whatever its words.
    const fw = s.work[args.work], verdict = String(action === 'done' ? args.noChange?.evidence || '' : args.note || '');
    const flakes = !fw || redOnMainText(verdict) ? [] : action === 'settle_finding' && args.status === 'accepted' ? fw.findings.filter(f => f.id === args.findingId && f.status === 'open' && f.source?.type === 'ci')
      : action === 'done' && args.noChange ? fw.findings.filter(f => f.status === 'open' && f.source?.type === 'ci' && sameSha(f.source.head, fw.head)) : [];
    // It quotes CircleCI's failure message, so it is judged on what failed there (a MySQL syntax error passed as a flake).
    const head20 = m => String(m).split('\n')[0].trim().slice(0, 20);
    const unread = flakes.find(f => Object.keys(f.source.messages || {}).length && !Object.values(f.source.messages).some(m => verdict.includes(head20(m))));
    if (unread) return [409, { error: `${unread.id} can't be settled as a flake without CircleCI's failure message: quote its first line (at least its first 20 characters). ${Object.entries(unread.source.messages).slice(0, 3).map(([t, m]) => `${t}: "${String(m).split('\n')[0].slice(0, 200)}"`).join('; ')}. A deterministic error (a syntax error, a missing method) is not a flake.` }];
    // The same test red on two heads isn't a flake.
    const repeat = flakes.flatMap(f => redBefore(fw, f).map(r => ({ ...r, of: f.id })))[0];
    if (repeat) return [409, { error: `${repeat.of} can't be settled as a flake: ${repeat.test} was also red at ${repeat.head.slice(0, 7)} (${repeat.finding}). The same test red on two heads isn't a flake (W-883): fix it, or show it red on main ("red on main: <test>").` }];
    // DQ-332 a: a flake verdict while the PR is still red at its head names the one CircleCI run started to prove it.
    // Only a red CircleCI job can be proved by a CircleCI rerun; a GitHub Actions check can't.
    const checks = fw && observed().prChecks?.get(fw.links?.pr), redNow = checks && sameSha(checks.head, fw.head) ? (checks.failing || []).filter(c => circleCheck(c) && flakes.some(f => !f.source.checks || f.source.checks.includes(c))) : [];
    const rerun = action === 'done' ? args.noChange?.rerun : args.rerun;
    const rerunLinks = (c, red) => [...new Set(red.map(n => c.links?.[n]?.replace(/\/job\/[^/]+$/, '')).filter(Boolean))].join(' ') || 'the PR\'s CircleCI workflow (no link read yet)';
    if (featureOn(s, config, 'ciRerun') && flakes.length && redNow.length && !String(rerun || '').trim())
      return [409, { error: `${flakes.map(f => f.id).join(', ')}: CI is still red at ${fw.head.slice(0, 7)} (${redNow.join(', ')}), so a flake verdict needs one CircleCI rerun at that head, and Alex starts it (DQ-389 c: no agent or factory reruns CI). Park this round with progress stage blocked, actor "alex" and waitingOn "Alex: rerun CircleCI at ${fw.head.slice(0, 7)} for ${flakes.map(f => f.id).join(', ')}: ${rerunLinks(checks, redNow)}". Green at ${fw.head.slice(0, 7)} afterwards: settle the flake again. Red again on the same test: fix it.` }];
    if (action === 'done' && args.noChange && supportOf(s, args.work)) args = { ...args, support: true };
    // A plan brought to Alex before any code (W-709): with his answer still open, the discovery round ends, not the record.
    if (action === 'done') args = { ...args, awaitsGo: !!(args.noChange && !args.support && s.work[args.work] && derivedCtx(s, args.work).openQuestions > 0) };
    if (action === 'reopen' && !supportOf(s, args.work)) return [409, { error: `${args.work} is not support work; reopen is only for a support record a diagnosis round closed (W-684).` }];
    // W-678: before an answer is recorded, the earlier decisions it may contradict are put to whoever records it.
    const answering = action === 'answer' && s.questions[args.id]?.status === 'open' && !s.questions[args.id].checkpoint && s.questions[args.id];
    if (answering) {
      const pl = observed().planning?.(), prior = priorDecisions(s, args.id, !pl ? undefined : pl.readAt ? pl.planning : null);
      const listed = [...prior.tbs.map(t => `${t.id} (${t.work}, answered ${t.choice || 'with a note'}): ${t.title}`), ...prior.decisions.map(d => `${d.id} (${d.project}, product decision): ${d.title}`)];
      if (args.contradicts === undefined && (listed.length || prior.unchecked))
        return [409, { error: `Before recording ${args.id}, check Alex's answer against the earlier decisions on the same behaviour (W-678).${listed.length ? ` Earlier decisions:\n- ${listed.join('\n- ')}` : ''}${prior.unchecked ? `\nNot checked: ${prior.unchecked}; look at the project's decisions.md yourself.` : ''}\nA product decision (D-n) wins over a TB answer: follow it and note the conflict. A newer TB answer overrides an older one it contradicts. If his answer contradicts one, first ask him: "This decision contradicts <TB-n / D-n: one-line summary>, are you sure?" Then re-send answer with contradicts: [the ids] and quote: his confirming words, verbatim. If it contradicts none, re-send with contradicts: [].`, prior }];
      if (args.contradicts !== undefined) {
        if (!Array.isArray(args.contradicts) || args.contradicts.some(r => !/^(TB|DQ|D)-\d+$/.test(r))) return [400, { error: 'contradicts is a list of DQ-n (or older TB-n) and D-n ids, [] for none.' }];
        const bad = args.contradicts.filter(r => DECISION_ID.test(r) && (s.questions[r]?.status !== 'answered' || s.questions[r].checkpoint));
        if (bad.length) return [409, { error: `${bad.join(', ')}: only an answered question that isn't a checkpoint can be superseded.` }];
        if (args.contradicts.length && !String(args.quote || '').trim()) return [400, { error: `Contradicting ${args.contradicts.join(', ')} needs quote: Alex's own words confirming it, after "This decision contradicts ..., are you sure?".` }];
        args = { ...args, priorShown: { tbs: prior.tbs.map(t => t.id), decisions: prior.decisions.map(d => d.id), unchecked: prior.unchecked } };
        const ds = args.contradicts.filter(r => /^D-/.test(r));
        if (ds.length) args = { ...args, note: `${args.note ? `${args.note} ` : ''}[Contradicts product decision ${ds.join(', ')}: the product decision governs until decisions.md changes.]` };
      }
    }
    // W-677: support work is diagnosed and signed off before anyone builds a fix, however the round is assigned.
    const unsigned = action === 'assign' && ['implementation', 'fixes'].includes(args.kind) && supportOf(s, args.work) ? ['intake', 'root-cause'].filter(cp => !signedOff(s, args.work, cp)) : [];
    if (unsigned.length) return [409, { error: `${args.work} is support work: a fix round starts only after Alex signs off its ${unsigned.join(' and ')} checkpoint${unsigned.length > 1 ? 's' : ''} (W-677). Assign a discovery round to diagnose it, then ask checkpoint ${unsigned[0]} with its details and park the round on that TB-n. ${NOT_SUPPORT}` }];
    // Phase 5 (Alex 12-09): people's feedback on a support PR is acted on only after Alex signs off a proposed resolution.
    const unresolved = action === 'assign' && args.kind === 'fixes' && twoGates(s) && supportOf(s, args.work) ? unresolvedFeedback(s, args.work) : [];
    if (unresolved.length) return [409, { error: `${args.work} is support work: feedback ${unresolved.join(', ')} is acted on only after Alex signs off a proposed resolution (Phase 5, Alex 12-09). Have your worker propose one without changing code, then ask checkpoint resolution with feedback (quoted, with links) and proposal; it covers every open feedback finding. ${NOT_SUPPORT}` }];
    // W-677: a support checkpoint goes to Alex alone, with the details he signs off and options only the factory sets.
    if (action === 'ask') delete args.covers;
    if (action === 'ask' && args.checkpoint) {
      if (!supportOf(s, args.work)) return [409, { error: `${args.work || 'A record'} is not a support record; checkpoints are for support work (W-677).` }];
      try { args = { ...args, ...checkpointAsk(args, s.work[args.work], { base: observed().prs?.get?.(s.work[args.work]?.links?.pr)?.base || null, set: checkpointsOf(s) }), options: checkpointOptions(args.checkpoint), recommend: null }; } catch (e) { return [400, { error: e.message }]; }
      const { thread: th, hasTask } = supportThreadOf(s, args.work);
      // A support record with no Teamwork task anywhere on its chain has no thread to read; one with a task waits for the snapshot.
      if (args.checkpoint === 'intake' && !th && hasTask) return [409, { error: `${args.work}'s Teamwork thread snapshot isn't fetched yet: the factory reads the whole thread for every support record within 10 minutes (W-685). File the intake after it appears.` }];
      const unread = args.checkpoint === 'intake' ? unreadComments(th, args.details?.threadRead) : [];
      if (unread.length) return [409, { error: `${args.work}'s intake must cover the whole thread (${th.path}): threadRead names none of comment(s) ${unread.join(', ')}. Read them and list every comment id in threadRead.` }];
      const first = (BEFORE[args.checkpoint] || []).filter(cp => !signedOff(s, args.work, cp));
      if (first.length) return [409, { error: `${args.work}'s ${args.checkpoint} checkpoint comes after Alex signs off ${first.join(' and ')} (W-677).` }];
    }
    if (action === 'route' && args.setOwner) args = { ...args, setOwnerOf: s.questions[args.id]?.work || undefined };
    // An ack or a create names the calling seat, never a claimed name.
    if (['ack', 'create'].includes(action)) args = { ...args, by: seat };
    let cmds = commandsFor(action, args);
    // W-678: whoever was acting on a superseded answer hears once, on that question's own record, to follow the newer one.
    if (answering) for (const r of (args.contradicts || []).filter(x => DECISION_ID.test(x))) {
      const old = s.questions[r], to = old.answer?.routeTo || s.work[old.work]?.stream || s.work[old.work]?.owner;
      if (to && ROLES[roleOf(config, to)]?.includes('ack')) cmds.push({ kind: 'message', payload: { to, work: old.work, about: { superseded: r }, text: `[software factory, automated, not Alex] Alex's answer to ${r} ("${old.title}") is superseded by his answer to ${args.id}: follow ${args.id}, not ${r}.` } });
    }
    // A duplicate close points at a record that stays open: two seats closing a pair into each other cancelled both (W-576).
    for (const c of cmds) {
      const into = c.payload?.type === 'absorb' ? c.payload.into : c.payload?.type === 'withdraw' ? c.payload.duplicateOf : null;
      if (into && TERMINAL.includes(s.work[into]?.phase)) return [409, { error: `${into} is ${s.work[into].phase}, so ${c.target} can't be closed as its duplicate. If ${c.target} carries the work, keep it open (and close ${into}'s duplicate the other way if needed).` }];
    }
    // A ready triage is the review a "review by" hold asked for, or the call a deferral waited on, so it settles both (W-539, W-1368).
    if (tw && !args.reviewBy && !args.deferredTo) cmds = [...cmds, ...(tw.externalDeps || []).filter(d => (d.review || d.deferred) && d.text !== args.releaseHold).map(d => ({ kind: 'event', target: args.work, payload: { type: 'hold_released', text: d.text } }))];
    // Acking a request also closes the seat's inbox message about it.
    if (action === 'ack' && /^W-\d+\/R\d+$/.test(args.ref)) cmds = [...cmds, ...Object.values(s.messages).filter(m => m.to === seat && !m.ackedAt && [m.about?.requests].flat().includes(args.ref)).map(m => ({ kind: 'ack_message', target: m.id, payload: { outcome: args.outcome } }))];
    // W-800: a support record builds on a hotfix/ branch, so no brief can put it on main.
    const branchNamed = ['assign', 'progress'].includes(action) && args.branch && String(args.branch).trim();
    // Work already on a PR keeps its branch (in-flight support PRs are re-cut by their streams, not here).
    if (branchNamed && !isHotfixBranch(branchNamed) && supportOf(s, args.work) && s.work[args.work] && hotfixRepo(s.work[args.work]) && !s.work[args.work].links?.pr) return [409, { error: `${args.work} is support work: ${HOTFIX_RULE}. Use a hotfix/ branch (the factory set ${s.work[args.work]?.links?.branch || 'none yet'}). ${NOT_SUPPORT}` }];
    const ctx = { now: now(), by: seat };
    // Done and approval waits are checked against GitHub as it is now, not as last polled.
    // One fixes round per PR (W-377): a second one on a PR another record is already fixing is refused.
    const pr8 = action === 'assign' && args.kind === 'fixes' && s.work[args.work]?.links?.pr;
    const fixing = pr8 && Object.values(s.work).flatMap(o => o.id !== args.work && o.links?.pr === pr8 ? (o.assignments || []).filter(a => a.kind === 'fixes' && ['queued', 'started'].includes(a.status)).map(a => `${o.id} ${a.id}`) : [])[0];
    if (fixing) return [409, { error: `${pr8} is already being fixed by ${fixing}; add to that round instead of starting a second one.` }];
    const closing = action === 'triage' && args.bucket === 'close';
    const pr = (['done', 'await_approval'].includes(action) || closing) && (args.pr || s.work[args.work]?.links?.pr);
    const remote = pr ? await readPr(pr) : null;
    if (closing) ctx.prState = remote;
    if (action === 'done' && args.assignmentId) Object.assign(ctx, { prHead: remote?.head || null, prState: remote });
    if (action === 'await_approval') ctx.verifiedPrs = remote ? [remote] : [];
    // A review can name a commit GitHub has but the poller hasn't read yet (W-231): read the PR, and if that commit is
    // its head, record the head first so the review lands on it.
    const rec = s.work[args.work];
    if (action === 'review' && rec?.links?.pr && args.head && args.head !== rec.head) {
      const live = await readPr(rec.links.pr);
      if (live?.head && (live.head.startsWith(args.head) || args.head.startsWith(live.head))) cmds = [{ kind: 'observe_head', target: rec.id, payload: { sha: live.head, via: 'github', isDraft: live.isDraft } }, ...cmds.map(c => c.payload?.type === 'review' ? { ...c, payload: { ...c.payload, head: live.head } } : c)];
    }
    // PR work whose PR was closed unmerged (Alex's call, e.g. TB-126 a) resolves once GitHub confirms it closed.
    if (action === 'resolve' && rec?.links?.pr && (await readPr(rec.links.pr))?.state === 'CLOSED')
      cmds = cmds.map(c => c.payload?.type === 'resolve' ? { ...c, payload: { ...c.payload, prClosed: rec.links.pr } } : c);
    // What local-head did beyond its own grant shows Alex's words on the record (W-503).
    const word = role === 'local-head' && onAlexWord(args) && refusal(role, action, { ...args, alexAsked: undefined }, { seat, questions: s.questions });
    if (word && s.work[args.work]) cmds = [...cmds, { kind: 'event', target: args.work, payload: { type: 'note', text: `On Alex's word: "${onAlexWord(args)}"` } }];
    if (exitReport) { const r = args.report; cmds = [...cmds, { kind: 'event', target: args.work, payload: { type: 'exit_report', assignmentId: args.assignmentId, version: args.expectedVersion, head: args.head, changed: r.changed, proven: r.proven, unverified: r.unverified, risk: r.risk, ...(r.sameClass ? { sameClass: r.sameClass } : {}) } }]; }
    return [200, { ok: true, results: store.appendAll(cmds, ctx) }];
  }

  return async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return send(res, 403, { error: 'Local requests only.' });
      // Mounted local tools (W-574: megamap at /megamap/) answer their own prefix first; anything else falls through.
      for (const m of mounts) if (m && await m.handle(req, res)) return;
      const seat = req.headers['x-seat'];
      if (req.method === 'GET' && url.pathname === '/api/state') { const { work, questions, messages, seq, artifacts = {}, manifests = {}, deliverables = {} } = store.state; return send(res, 200, { work, questions, messages, seq, artifacts, manifests, deliverables }); }
      const art = req.method === 'GET' && /^\/api\/artifacts\/([0-9a-f]{64})$/.exec(url.pathname)?.[1];
      if (art && artifactRoot && existsSync(join(artifactRoot, art.slice(0, 2), art))) { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(readFileSync(join(artifactRoot, art.slice(0, 2), art))); }
      // Vendored page libraries (markdown for review-thread messages), by exact name only.
      const vendor = req.method === 'GET' && /^\/vendor\/([\w.-]+\.js)$/.exec(url.pathname)?.[1];
      if (vendor && VENDOR.includes(vendor)) { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=86400' }); return res.end(readFileSync(new URL(`../views/vendor/${vendor}`, import.meta.url))); }
      if (req.method === 'GET' && url.pathname === '/queue') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(readFileSync(QUEUE_PAGE)); }
      if (req.method === 'GET' && url.pathname === '/api/queue') { const o = observed(); return send(res, 200, queueView(store.state, o.queue || [], o.busy || [], Object.keys(config.routing?.supervisors || {}))); }
      if (req.method === 'GET' && url.pathname === '/projects') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(readFileSync(PROJECTS_PAGE)); }
      if (req.method === 'GET' && url.pathname === '/api/specs') return send(res, 200, observed().specs?.() || { counts: {}, rows: [] });
      if (req.method === 'GET' && url.pathname === '/api/projects') return send(res, 200, observed().projects?.() || { projects: [], loose: [], readAt: null });
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(readFileSync(PAGE)); }
      if (req.method === 'GET' && url.pathname === '/api/board') {
        const s = store.state, inbox = {};
        for (const m of Object.values(s.messages)) if (!m.ackedAt) inbox[m.to] = (inbox[m.to] || 0) + 1;
        const questions = Object.entries(s.questions).map(([id, q]) => ({ id, ...q })).filter(q => reachesAlex(q) && !q.checkpoint).map(({ id, title, work, recommend, amendments }) => ({ id, title, work, recommend, amendments: amendments || [], support: supportOf(s, work) }));
        const o = observed(), disk = Object.fromEntries((o.units || []).filter(u => o.health?.[u.id]).map(u => [u.supervisor?.label, o.health[u.id].diskPct]));
        return send(res, 200, { mode: readOnly ? 'shadow (read-only)' : 'live', seq: s.seq, buckets: config.buckets, questions, checkpoints: readTool(s, 'checkpoints'), checkpointsName: config.checkpoints?.name || CHECKPOINTS_NAME, decisionsName: config.decisions?.name || DECISIONS_NAME, inbox,
          newPrs: Object.values(s.work).filter(w => awaitsPrApproval(prGateView(s, w), config.prApproval)).map(w => ({ id: w.id, title: w.title, objective: w.objective || null, from: w.proposedFrom || w.source?.by || w.source?.type || null, repo: w.repo || null, support: supportOf(s, w.id), proposal: w.proposal || null, duplicateHits: w.duplicateHits || null })),
          awsRequests: Object.values(s.awsRequests || {}).filter(r => ['requested', 'approved', 'failed'].includes(r.status)).map(r => ({ ...r, title: s.work[r.work]?.title || null, support: supportOf(s, r.work) })),
          stale: staleWatched(s.work, Date.parse(now())),
          taskRequests: Object.values(s.taskRequests || {}).filter(t => ['requested', 'approved', 'failed'].includes(t.status)).map(t => ({ ...t, stuck: t.status === 'approved' && Date.parse(now()) - Date.parse(t.approvedAt) > STUCK_MS, waitsOnAlex: t.status === 'requested', support: supportOf(s, t.work) })),
          threads: Object.values(s.threads || {}).filter(t => !['resolved', 'dismissed'].includes(t.status)).map(t => ({ ...t, title: s.work[t.work]?.title || null, support: supportOf(s, t.work) })),
          drain: Object.fromEntries(o.drain || []), disk, streams: Object.keys(config.routing?.supervisors || {}), streamsOff: s.streamsOff || {}, failover: s.failover || null, quotaPark: s.quotaPark || null, usage: o.usage || null, supportPause: s.supportPause || null, dispatchHealth: o.dispatchHealth?.next ? { last: o.dispatchHealth.last || null, next: o.dispatchHealth.next, available: o.dispatchHealth.available } : null, restart: s.restartRequest ? { ...s.restartRequest, waiting: o.restartWaiting || [] } : null, toggles: Object.fromEntries(FEATURE_TOGGLES.map(n => [n, { enabled: featureOn(s, config, n), ...s.toggles?.[n] && { at: s.toggles[n].at, by: s.toggles[n].by } }])), escalationDev: s.escalationDev ? { ...s.escalationDev, current: currentDev(s.escalationDev, now()) } : null, megamap: !!config.megamap, cards: boardView(s, { supervisors: Object.keys(config.routing?.supervisors || {}), prApproval: config.prApproval, githubOwner: config.githubOwner, ...o })
            .map(c => ({ ...c, map: (p => p ? `/megamap/?project=${encodeURIComponent(p.id)}` : null)(projectFor(config.megamap, s.work[c.id] || {})), prMap: prMapFor(config.megamap, s.work[c.id] || {}) })) });
      }
      if (req.method === 'GET' && url.pathname === '/api/escapes') {
        const items = Object.values(store.state.work).flatMap(escapes), count = k => items.reduce((m, e) => ({ ...m, [e[k]]: (m[e[k]] || 0) + 1 }), {});
        return send(res, 200, { total: items.length, byReview: count('review'), byPr: count('pr'), items });
      }
      const cs = req.method === 'GET' && casesEnabled(config) && /^\/api\/(case|devlog)\/(W-\d+)$|^\/api\/devlog\/project\/([\w.-]+)$/.exec(url.pathname);
      if (cs) {
        const out = cs[3] ? projectLog(store.state, cs[3]) : cs[1] === 'case' ? caseOf(store.state, cs[2]) : devLog(store.state, cs[2]);
        if (!out) return send(res, 404, { error: `Nothing recorded for ${cs[2] || cs[3]}.` });
        if (typeof out !== 'string') return send(res, 200, out);
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' }); return res.end(out);
      }
      if (req.method === 'GET' && url.pathname === '/api/scorecard' && scorecardEnabled(config)) {
        const until = url.searchParams.get('until') || now(), since = url.searchParams.get('since') || new Date(Date.parse(until) - 7 * 86400000).toISOString();
        return send(res, 200, { since, until, rows: scorecard(store.state, { since, until, codexSince: codexSinceOf(config) }), replayable: replayable(store.state) });
      }
      if (req.method === 'GET' && url.pathname === '/api/tools') return send(res, 200, toolsFor(roleOf(config, seat), { scorecard: scorecardEnabled(config), supportTwoGates: twoGates(store.state) }));
      if (req.method === 'GET' && url.pathname === '/api/whoami') return send(res, 200, { ip: req.socket.remoteAddress, headers: req.headers });
      if (req.method === 'GET' && url.pathname === '/api/inbox') return send(res, 200, { seat, messages: Object.values(store.state.messages).filter(m => m.to === seat && !m.ackedAt) });
      const tc = req.method === 'GET' && url.pathname.match(/^\/api\/threads\/(RT-\d+)\/comments$/);
      if (tc) {
        const t = store.state.threads?.[tc[1]];
        if (!t) return send(res, 404, { error: `There is no thread request ${tc[1]}.` });
        if (!gh?.threadComments) return send(res, 405, { error: 'This factory does not read GitHub.' });
        return send(res, 200, { comments: (await gh.threadComments(t.threadId)).map(c => ({ ...c, mine: c.by === config.githubLogin })) });
      }
      if (req.method === 'POST' && url.pathname === '/api/threads/resolve') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly || !gh) return send(res, 405, { error: 'This factory does not write to GitHub.' });
        const { ids = [], note = null } = await readBody(req);
        const results = await resolveThreads(store, ids, gh, now);
        for (const w of new Set(ids.map(id => store.state.threads[id]?.work))) alexNote(w, note, 'Alex, resolving its review threads');
        return send(res, 200, { results });
      }
      if (req.method === 'POST' && url.pathname === '/api/escalation-dev') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory does not write.' });
        const login = String((await readBody(req)).login || '').trim().replace(/^@/, '');
        if (login && !validLogin(login)) return send(res, 400, { error: `"${login}" isn't a GitHub login.` });
        store.append({ kind: 'escalation_dev', payload: { login: login || null } }, { now: now(), by: 'Alex (dashboard)' });
        return send(res, 200, { escalationDev: store.state.escalationDev });
      }
      if (req.method === 'POST' && url.pathname === '/api/feature-toggle') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory does not write.' });
        const { name, enabled } = await readBody(req);
        if (!FEATURE_TOGGLES.includes(name)) return send(res, 400, { error: `name is one of ${FEATURE_TOGGLES.join(', ')}.` });
        store.append({ kind: 'feature_toggle', payload: { name, enabled: !!enabled } }, { now: now(), by: 'Alex (dashboard)' });
        return send(res, 200, { enabled: featureOn(store.state, config, name) });
      }
      // Alex 12-08: queue a factory restart; the factory runs it at its next quiet moment (core/restart.mjs).
      if (req.method === 'POST' && url.pathname === '/api/restart') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory does not write.' });
        const { reason, by } = await readBody(req);
        if (!String(reason || '').trim()) return send(res, 400, { error: 'reason says what the restart loads, e.g. the commit and record.' });
        store.append({ kind: 'restart_request', payload: { reason: String(reason).trim() } }, { now: now(), by: String(by || 'Alex (dashboard)').trim() });
        return send(res, 200, { restart: store.state.restartRequest });
      }
      if (req.method === 'POST' && url.pathname === '/api/stream-off') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory does not write.' });
        const { stream, off, why, by } = await readBody(req);
        if (!config.routing?.supervisors?.[stream]) return send(res, 400, { error: `stream is one of ${Object.keys(config.routing?.supervisors || {}).join(', ')}.` });
        store.append({ kind: 'stream_off', payload: { stream, off: !!off, why: String(why || '').trim() || null } }, { now: now(), by: String(by || '').trim() || 'Alex (dashboard)' });
        return send(res, 200, { streamsOff: store.state.streamsOff || {} });
      }
      if (req.method === 'POST' && url.pathname === '/api/failover') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory does not write.' });
        const { on, from, why, by } = await readBody(req);
        if (on && ![undefined, null, 'claude', 'codex'].includes(from)) return send(res, 400, { error: 'from is claude or codex.' });
        const who = { now: now(), by: String(by || '').trim() || 'Alex (dashboard)' }, note = String(why || '').trim() || null;
        // Off clears a usage-limit hold first, keeping the failover; a second off switches back.
        if (!on && store.state.quotaPark) store.append({ kind: 'quota_park', payload: { on: false, why: note } }, who);
        else store.append({ kind: 'failover', payload: { on: !!on, why: note, ...on && { from: from || 'claude' } } }, who);
        return send(res, 200, { failover: store.state.failover || null, quotaPark: store.state.quotaPark || null });
      }
      if (req.method === 'POST' && url.pathname === '/api/support-pause') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory does not write.' });
        const { paused } = await readBody(req);
        store.append({ kind: 'support_pause', payload: { paused: !!paused } }, { now: now(), by: 'Alex (dashboard)' });
        return send(res, 200, { supportPause: store.state.supportPause });
      }
      if (req.method === 'POST' && url.pathname === '/api/aws-requests') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory does not write.' });
        const { ids = [], decision, note } = await readBody(req);
        if (!['approve', 'decline'].includes(decision)) return send(res, 400, { error: 'decision is approve or decline.' });
        const results = await decideAwsRequests(store, ids, decision, note, awsHost, now);
        if (decision === 'approve') for (const id of ids) alexNote(store.state.awsRequests[id]?.work, note, `Alex, approving AWS access ${id}`);
        return send(res, 200, { results });
      }
      if (req.method === 'POST' && url.pathname === '/api/task-requests') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory is read-only (shadow mode).' });
        const { ids = [], decision, note = null } = await readBody(req);
        if (!['approve', 'decline'].includes(decision)) return send(res, 400, { error: 'decision is approve or decline.' });
        const results = await decideTaskRequests(store, ids, decision, note, tw, now);
        if (decision === 'approve') for (const id of ids) alexNote(store.state.taskRequests[id]?.work, note, `Alex, approving Teamwork task ${id}`);
        return send(res, 200, { results });
      }
      if (req.method === 'GET' && url.pathname === '/api/deliverables') {
        const ds = Object.values(store.state.deliverables || {}).map(d => ({ ...d, record: store.state.work[d.work] ? { title: store.state.work[d.work].title, phase: store.state.work[d.work].phase } : null }));
        return send(res, 200, { deliverables: ds.sort((a, b) => b.at.localeCompare(a.at)) });
      }
      if (req.method === 'POST' && url.pathname === '/api/deliverables/archive') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory is read-only (shadow mode).' });
        const { ids = [], note = null, unarchive = false } = await readBody(req);
        const results = ids.map(id => { try { store.append({ kind: 'deliverable_archive', target: id, payload: { note, unarchive: !!unarchive } }, { now: now(), by: 'Alex (dashboard)' }); return { id, ok: true }; } catch (e) { return { id, error: e.message }; } });
        return send(res, 200, { results });
      }
      if (req.method === 'POST' && url.pathname === '/api/pr-approvals') {
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        if (readOnly) return send(res, 405, { error: 'This factory is read-only (shadow mode).' });
        const { ids = [], decision, note = null } = await readBody(req);
        if (!['approve', 'decline'].includes(decision)) return send(res, 400, { error: 'decision is approve or decline.' });
        const why = String(note || '').trim();
        const results = ids.map(id => { try {
          store.append({ kind: 'event', target: id, payload: decision === 'approve' ? { type: 'pr_approved' } : { type: 'withdraw', note: `Alex declined opening a new PR for it (dashboard)${why ? `: ${why}` : '.'}` } }, { now: now(), by: 'Alex (dashboard)' });
          if (decision === 'approve') alexNote(id, why, 'Alex, approving the new PR, with instructions');
          return { id, ok: true };
        } catch (e) { return { id, error: e.message }; } });
        return send(res, 200, { results });
      }
      if (req.method === 'POST' && url.pathname === '/api/actions') {
        // A custom header a web page can't send cross-origin without a preflight this server never answers.
        if (req.headers['x-factory'] !== '1') return send(res, 403, { error: 'Missing x-factory header.' });
        const { action, args = {} } = await readBody(req);
        if (readOnly && !READ_TOOLS.includes(action)) return send(res, 405, { error: 'This factory is read-only (shadow mode).' });
        if (READ_TOOLS.includes(action)) return toolsFor(roleOf(config, seat), { scorecard: scorecardEnabled(config), supportTwoGates: twoGates(store.state) }).some(t => t.name === action) ? send(res, 200, readTool(store.state, action, args, observed().queue || [])) : send(res, 403, { error: `${seat} has no ${action} tool.` });
        return send(res, ...await act(seat, action, args));
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) { return send(res, 400, { error: e.message }); }
  };
}
