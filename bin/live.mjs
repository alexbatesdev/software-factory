#!/usr/bin/env node
// Live mode: V2 is the system of record; only this process writes the log. It polls, decides, messages and wakes seats, dispatches, marks PRs ready.
// Run: FACTORY_MODE=live node --env-file="$HOME/Code/repos/teamwork mini mcp/.env" bin/live.mjs
if (process.env.FACTORY_MODE !== 'live') { console.error('Refusing to run: set FACTORY_MODE=live.'); process.exit(2); }
import { homedir } from 'node:os';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, derivedCtx, supportOf, prGateView, skippedIds, featureOn, streamsOff } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { createMcp } from '../mcp/server.mjs';
import { sandboxSeat } from '../core/sandbox-seat.mjs';
import { randomBytes } from 'node:crypto';
import { projectPrs, projectTasks, headCommands, ancestryWanted, healthCommands, trackedRedOnMain, checksToCompare, recordPrKey, taskIdOf, projectCommands, auditMissed } from '../core/observe.mjs';
import { sourceCommands, sourceIndex } from '../core/correlate.mjs';
import { parseAcs } from '../core/derive.mjs';
import { inboxCommands, expiredMessages, restartCommands } from '../core/inbox.mjs';
import { wakePlan, waitsForInput } from '../core/wake.mjs';
import { loadNotifierCache, saveNotifierCache } from '../core/notifier-cache.mjs';
import { serverBehindNote, routeOf, openRounds, queuedForStream, notifiedReviewHeads } from '../core/notifier.mjs';
import { autoDispatchPlan, busyStreams, workersDown, resumeTold, toldRequests as toldNow, dispatches, heldRoundRequests, startedOn } from '../core/dispatch.mjs';
import { dispatchHealth } from '../core/dispatch-health.mjs';
import { scoutPlan } from '../core/scout.mjs';
import { routinePlan } from '../core/routines.mjs';
import { mergeCloses, mergeCommands, holdReleases, closedPrWithdrawals, closedPrAsks, staleRestartParks, productionChecks, needsBackport, watched, questionHolds, watchedPrs, reviewsDue, contradictions } from '../core/units.mjs';
import { TERMINAL, PRODUCTION, targetsProduction, trackOf, stranded, heldReviewed, waitsOnQuestion, observeHealth, skipNotes, REVIEW_CAP_FROM, settledRequests, circleCheck, needsPrApproval } from '../core/work.mjs';
import { readPrLines, readPrHealth, readPrs, readMain, readCompare, readGrowth, readOpenPrFiles, readTeamPrs, readOpenPrsInto } from '../sources/github.mjs';
import { duplicateCommands, unbuiltProposals, repoOf } from '../core/duplicates.mjs';
import { readTasks, readTopParents, readTaskFeedback, createTask, getTask, findTask, readTree, postTaskComment, taskComments, taskThread } from '../sources/teamwork.mjs';
import { readPlanning } from '../sources/planning.mjs';
import { circleReady, readJobFailures, readPipeline } from '../sources/circleci.mjs';
import { rerunsDue, rerunVerdict } from '../core/reruns.mjs';
import { compareCheck, compareWarnings, withStaleness } from '../core/ci-compare.mjs';
import { runBrakeman, AUDIT_CHECK } from '../sources/audit.mjs';
import { buildProjects, planBranches, planningMergeWaits, inferRoots, projectNote, projectRoots, resolveSpec, specFollowUps, specView, triageCreates, taskOf } from '../core/projects.mjs';
import { threadSnapshot, threadNews, backportCreate, hotfixStamp, twoGates } from '../core/support.mjs';
import { list as readFleet, listBlocked, herdrRaw } from '../fleet/herdr.mjs';
import { seatsOf, planSeatRestarts, stopSeat, startSeat, seatUp, seatRenames, argvOf, staleLaunch } from '../fleet/factory.mjs';
import { toolsFor } from '../mcp/server.mjs';
import { roleOf } from '../core/api.mjs';
import { LEAD_ROLE, DEVELOPER_ROLE } from '../core/capabilities.mjs';
import { execFile, spawn } from 'node:child_process';
import { restartGate, restartDoneCommands, restartHolds } from '../core/restart.mjs';
import { promisify } from 'node:util';
import { createLogWake } from '../wake/log.mjs';
import { reconcile as reconcileBlocked, nextAlert, blockedPollMs, afterRestart, prune as pruneBlocked } from '../core/blocked-alert.mjs';
import { syncResolvedThreads } from '../effects/threads.mjs';
import { syncQuestionPosts } from '../effects/question-posts.mjs';
import { autoReadyTick } from '../effects/pr-ready.mjs';
import { RESTART_TRIES, openJobsSince, reviveWorker, reviveNotices } from '../core/revive.mjs';
import { keepSandboxes, planRecycles, toollessWorkers, releaseFinished, blockKey, diskNote, hungWorkers, execDetail } from '../core/recycle.mjs';
import { retainArtifacts, unretainedStreams, storeBytes, looksSecret } from '../core/artifacts.mjs';
import { readReport, readUsage } from '../hosts/sbx.mjs';
import { contextNotices, readSeatContext, readQuotaEvidence, readQuotaUsage } from '../fleet/context.mjs';
import { readFile } from 'node:fs/promises';
import { backup, backupPlan, verifyApart } from './backup.mjs';
import { createRuntimeLog } from '../core/runtime-log.mjs';
import { captureManifests, manifestsDue } from '../core/manifest.mjs';
import { outcomes, outcomesMarkdown, codexSinceOf, scorecard, scorecardEnabled, scorecardMarkdown } from '../core/outcomes.mjs';
import { usageDue, costOf, sumTokens } from '../core/usage.mjs';
import { autoMergePlan, labelPlan, DO_NOT_MERGE } from '../core/automerge.mjs';
import { readHostUsage } from '../hosts/usage.mjs';
import { missedMs, freshPool } from '../hosts/net.mjs';
import { retryingMount } from '../hosts/megamap.mjs';
import { checkConfig } from '../core/preflight.mjs';
import { ROLES } from '../core/capabilities.mjs';
import { gh as liveGh, reviewState, requestReview } from '../effects/github.mjs';
import { rerequestPlan } from '../core/rerequest.mjs';
import { escalationAsk, escalationPlan, openEscalationAsk, currentDev } from '../core/escalation.mjs';
import { syncStandards, skillSyncNotice } from '../hosts/standards.mjs';
import { agentOf, seatAgent } from '../fleet/factory.mjs';
import { refreshAgents, failedOver, quotaDecision, failoverWay, isCodex, codexReviewTuning } from '../core/agents.mjs';

// Dry run (FACTORY_DRY=1, FACTORY_DB=<a copy of data/factory.db>): reads are real, nothing is typed, marked or moved.
const DRY = process.env.FACTORY_DRY === '1';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const supervisors = Object.keys(config.routing.supervisors);
const DB = process.env.FACTORY_DB || join(ROOT, 'data/factory.db');
const ARTIFACTS = join(dirname(DB), 'artifacts'), CODE = join(homedir(), 'Code') + '/';
const LOG = join(dirname(DB), 'live.log');
const run = promisify(execFile);
const gh = DRY ? { ...liveGh, ready: async url => { throw new Error(`dry run: would mark ${url} ready`); } } : liveGh;
const wake = DRY ? createLogWake(join(dirname(DB), 'would-wake.jsonl')) : (await import('../wake/herdr.mjs')).wake;
const PORT = Number(process.env.FACTORY_PORT || 4848);
const now = () => new Date().toISOString();
const runtime = createRuntimeLog(join(dirname(DB), 'runtime.jsonl'), { now, warn: m => log(m) });
const log = (...a) => { console.log(now().slice(11, 19), ...a); appendFileSync(LOG, `${now()} ${a.join(' ')}\n`); runtime.line(a.join(' ')); };
const by = name => ({ now: now(), by: name });
// One command at a time: a refused observation is logged and the rest still land.
const apply = (cmds, who) => { for (const c of cmds) try { store.append(c, by(who)); } catch (e) { log(`refused ${c.kind} ${c.target || ''}: ${e.message}`); } };

mkdirSync(dirname(DB), { recursive: true });
// Config preflight: problems are said at start, and to the factory lead; the factory still starts.
const CONFIG_PROBLEMS = checkConfig(config, { roles: ROLES, exists: existsSync, home: homedir() });
const store = openStore(DB, { supervisors });
// What the factory leaves alone this tick: the exclude list, plus support records while Alex has support paused.
// The factory lead's seat: config.boardLead.seat, else the seat config.roles gives the lead role.
const LEAD = config.boardLead?.seat || Object.entries(config.roles || {}).find(([, r]) => r === LEAD_ROLE)?.[0] || 'factory lead';
const skipped = () => ({ exclude: skippedIds(store.state, config) });
log(`${DRY ? 'DRY RUN' : 'live'}: ${DB} at seq ${store.state.seq}`);
for (const p of CONFIG_PROBLEMS) log(`config preflight: ${p}`);
if (CONFIG_PROBLEMS.length && !DRY) { const key = createHash('sha256').update(CONFIG_PROBLEMS.join('\n')).digest('hex').slice(0, 12);
  if (!Object.values(store.state.messages).some(m => m.about?.configPreflight === key)) store.append({ kind: 'message', payload: { to: LEAD, about: { configPreflight: key }, text: `[software factory] config.json preflight found ${CONFIG_PROBLEMS.length} problem(s): ${CONFIG_PROBLEMS.join('; ')}. File a factory record for the factory developer.` } }, by('factory')); }
// Intake triage covers records created since the final import, the moment V2 became the system of record.
const LIVE_SINCE = store.rows()[0]?.at || now();

const NOTIFIER_CACHE = join(dirname(DB), 'notifier-cache.json'), notifierCache = loadNotifierCache(NOTIFIER_CACHE);
let notifierSaved = '';
let fleet = null, watches = notifierCache.watches, woken = notifierCache.woken, openPrs = new Map(), prChecks = new Map(), prsReadAt = null, lastPlan = [], ownPrs = new Map(), heldRequests = new Set(), projectNotes = {}, lastBusy = [];
// Projects (Alex, 11-16): the planning repo and each active project's Teamwork tree, read every 30 min and kept for a restart.
const PROJECTS_CACHE = join(ROOT, 'data/projects-cache.json');
// What spec resolution reads: the last planning read (null until there is one) and the project trees.
const specRead = () => ({ planning: projectsRead.readAt ? projectsRead.planning : null, trees: projectsRead.trees, prTasks: w => prBodyTasks.get(recordPrKey(w, config.githubOwner)) || [] });
let prBodyTasks = new Map();
let projectsRead = (() => { try { return JSON.parse(readFileSync(PROJECTS_CACHE, 'utf8')); } catch { return { planning: [], trees: {}, readAt: null }; } })();
// Worker hosts (Alex, 11-04): disk readings, cycles under way or failed, and the streams draining for one.
const RC = { enabled: false, threshold: 0.75, hardStop: 0.9, host: 'sbx', healthMs: 300000, ...config.recycle };
const diskLogged = {};
let hardStops = new Map(), recycleBlocked = new Set();
const host = RC.enabled ? await import(`../hosts/${RC.host}.mjs`) : null;
let health = {}, recycling = {}, drain = new Map(), drainRead = false, restartFailedAt = {}, failing = {}, goneTwice = new Set(), mcpInits = {};
// Each sbx worker's model and effort (deep-model, Alex 11-11): what it was last started with, and restarts a record asked for.
const TUNED = join(dirname(DB), 'worker-tuning.json');
const tuned = (() => {
  try {
    const agents = failedOver(config, store.state.failover).routing.supervisors;
    return Object.fromEntries(Object.entries(JSON.parse(readFileSync(TUNED, 'utf8'))).filter(([to, tuning]) => !isCodex(agents, to) || tuning.observed));
  } catch { return {}; }
})();
// Failed restarts in a row per worker with no agent, kept across server restarts so a given-up worker is told about once (W-1283).
const REVIVING = join(dirname(DB), 'worker-revivals.json');
const reviving = (() => { try { return JSON.parse(readFileSync(REVIVING, 'utf8')); } catch { return {}; } })();
const saveReviving = () => writeFileSync(REVIVING, JSON.stringify(reviving, null, 2));
const retune = new Map();
const retuning = new Map();
let dispatchObservation, fleetReadAt = 0;
const dispatchHealthView = () => config.boardLead?.checkIn === false ? null
  : watches.dispatchHealth?.next ? watches.dispatchHealth : dispatchHealth(undefined, { now: now(), available: false }).watch;
// Teamwork due dates by task id, from the last poll: the priority score's deadline (Phase 5, toggle priorityScore).
let taskDue = new Map();
// A refusal that repeats every tick is logged once.
const seen = new Set(), once = line => onceKey(line, line), onceKey = (key, line) => { if (!seen.has(key)) { seen.add(key); log(line); } };
const quiet = {}, screens = {};

// Questions filed as JSON files, the fallback when a seat's MCP tools are down (~/Code/CLAUDE.md).
const INBOX = join(ROOT, 'inbox');
function ingestInbox() {
  if (DRY || !existsSync(INBOX)) return;
  for (const d of ['done', 'rejected']) mkdirSync(join(INBOX, d), { recursive: true });
  for (const f of readdirSync(INBOX).filter(f => f.endsWith('.json'))) {
    const src = join(INBOX, f);
    try {
      const q = JSON.parse(readFileSync(src, 'utf8'));
      if (!q.from || !q.title || !Array.isArray(q.options) || q.options.length < 2 || q.options.some(o => !o.key || !o.text)) throw new Error('needs "from", "title" and at least two options with "key" and "text"');
      const work = q.work && store.state.work[q.work] ? q.work : (q.item && sourceIndex(store.state).get(q.item)) || null;
      const { id } = store.append({ kind: 'ask', payload: { ...q, work } }, by(String(q.from)));
      renameSync(src, join(INBOX, 'done', `${id}-${f}`));
      log(`question ${id} from ${q.from}`);
    } catch (e) { renameSync(src, join(INBOX, 'rejected', f)); writeFileSync(join(INBOX, 'rejected', `${f}.error.txt`), `${e.message}\n`); }
  }
}

function autoDispatchTick() {
  if (!config.autoDispatch?.enabled) return;
  const s = store.state;
  const skipCfg = skipped();
  const prs = { owner: config.githubOwner, prState: u => openPrs.get(u)?.state || null };
  // Projects phase B: a project's task carries whether its project is ready for it.
  const built = buildProjects({ ...projectsRead, works: s.work, prs: ownPrs, me: config.githubLogin, meName: config.teamworkName }).projects;
  const gates = new Map(built.flatMap(p => p.leaves.filter(l => l.work).map(l => [l.work, { slug: p.slug, ...l.gate }])));
  // Phase C: a project task's notices point its supervisor at the plan the worker follows and the task's test plan.
  projectNotes = Object.fromEntries(built.flatMap(p => p.leaves.filter(l => l.work && p.factoryPlan).map(l => [l.work, projectNote(p, l, resolveSpec(s.work[l.work], specRead()))])));
  const views = Object.values(s.work).map(w => ({ ...prGateView(s, w), ...derivedCtx(s, w.id, prs), ...(gates.has(w.id) ? { projectGate: gates.get(w.id) } : {}), hotfix: targetsProduction(openPrs.get(w.links?.pr)?.base) }));
  const terminals = [...(fleet?.others || []), ...(fleet?.units || []).flatMap(u => [u.supervisor, u.worker].filter(Boolean))].filter(a => a.workspace === 'Terminals').map(a => a.label);
  const toldRequests = toldNow(s.work, s.messages);
  // A stream whose worker isn't running takes no new work either (W-698); only a fresh fleet read says so.
  const hung = hungWorkers(failing, Date.now()).map(h => fleet?.units.find(u => u.id === h.unit)).filter(u => u?.supervisor).map(u => [u.supervisor.label, `${u.worker.label}'s sandbox isn't answering`]);
  const held = new Map([...(fleet ? workersDown(fleet.units, config.routing.supervisors) : []), ...hung, ...drain, ...retuning, ...streamsOff(store.state), ...restartHolds(store.state.restartRequest, Object.keys(config.routing.supervisors), Date.now()), ...store.state.quotaPark ? Object.keys(config.routing.supervisors).map(k => [k, 'Provider quota hold']) : []]);
  const reserveReviews = supervisors.filter(to => config.routing.supervisors[to]?.worker && !held.has(to) && isCodex(config.routing.supervisors, to) && !startedOn(s.work, [to, config.routing.supervisors[to].worker]));
  const sent = Object.fromEntries(Object.values(s.messages).filter(m => m.about?.idleQueue).map(m => [m.about.idleQueue, true]));
  const reviewHeads = new Map(notifiedReviewHeads(reserveReviews.flatMap(to => queuedForStream(s.work, to)), sent).map(d => [d.to, d]));
  const reserved = new Map([...held, ...[...reviewHeads].map(([to, d]) => [to, d.work])]);
  const plan = autoDispatchPlan(views, { supervisors: config.routing.supervisors, ...skipCfg, drain: reserved, prApproval: config.prApproval, reviewAgent: config.reviewAgent, models: config.models, ignoreRepos: config.ignoreRepos, running: tuned, toldRequests, now: now(), agentFallbackMs: config.autoDispatch?.agentFallbackMs, score: featureOn(store.state, config, 'priorityScore') ? { due: new Map(views.map(w => [w.id, taskDue.get(taskIdOf(w))]).filter(([, d]) => d)), nowMs: Date.parse(now()) } : null }, { terminals });
  heldRequests = heldRoundRequests(plan);
  const holds = views.filter(w => trackOf(w, skipCfg) !== 'stream' || w.waitingOn || w.intakeHold || w.openDeps?.length || w.externalDeps?.length || w.projectGate?.ready === false || needsPrApproval(w, config.prApproval));
  const heldWorks = new Set([...holds, ...plan.filter(p => !p.action)].map(w => w.id));
  const questionWorks = new Set(views.filter(w => w.openQuestions).map(w => w.id));
  const cleared = new Set(views.flatMap(w => w.parked.filter(a => a.cleared).map(a => `${w.id}/${a.assignmentId}`)));
  dispatchObservation = { plan, holds: held, heldWorks, questionWorks, cleared, reviewHeads, needsReviewTune, ignoreRepos: config.ignoreRepos };
  // One factory queue (W-505): a waiting round moves to the free stream; its owner follows when it was the old stream's.
  for (const p of plan.filter(p => p.action === 'route')) {
    const w = s.work[p.id], old = config.routing.supervisors[w.stream];
    const owner = [w.stream, old?.worker].includes(w.owner) ? { owner: p.to } : {};
    try { store.appendAll([{ kind: 'update', target: p.id, payload: { stream: p.to, ...owner } }, { kind: 'event', target: p.id, payload: { type: 'note', text: `Factory queue: ${p.request} goes to ${p.to}: ${p.reason}.` } }], by('factory (auto-dispatch)')); log(`route ${p.request} -> ${p.to}`); }
    catch (e) { log(`route ${p.request} refused: ${e.message}`); }
  }
  lastPlan = plan;
  lastBusy = [...busyStreams(views, { supervisors: config.routing.supervisors, drain: reserved, toldRequests })];
  // Only this tick's plan: a retune planned while the stream was briefly free must not outlive it (W-987).
  retune.clear();
  for (const p of plan.filter(p => p.action === 'retune')) if (!retune.has(p.to)) { retune.set(p.to, p); once(`retune ${p.to} for ${p.id}: ${p.reason}`); }
  for (const p of plan.filter(p => p.action === 'resume')) {
    const key = `${p.id}/${p.assignmentId}/v${p.version}`;
    if (resumeTold(store.state.work, store.state.messages, key, p.to)) continue;
    const moved = p.from ? [{ kind: 'update', target: p.id, payload: { stream: p.to, owner: p.to } },
      { kind: 'message', payload: { to: p.from, work: p.id, about: { resumedAway: key, fyi: true }, text: `[software factory, automated, not Alex] ${p.id} ${p.assignmentId} resumes on ${p.to}: ${p.reason}. Nothing to do.` } }] : [];
    apply([...moved, { kind: 'message', payload: { to: p.to, work: p.id, about: { resume: key }, text: `[software factory] Resume ${p.id} ${p.assignmentId}: ${p.reason}. Brief a fresh worker from its handoff, then progress ${p.assignmentId} --stage started${p.owner ? ` --owner "${p.owner}"` : ''}.` } },
      { kind: 'event', target: p.id, payload: { type: 'note', text: `Resume sent to ${p.to}: ${p.reason}.` } }], 'factory (auto-dispatch)');
    log(`resume ${p.id} ${p.assignmentId} -> ${p.to}`);
  }
  // W-582: a queued round offered to a free stream moves there; its new supervisor takes it over, the old one hears.
  for (const p of plan.filter(p => p.action === 'offer')) {
    const sup = to => config.routing.supervisors[to]?.worker;
    try {
      store.appendAll([{ kind: 'update', target: p.id, payload: { stream: p.to, owner: p.to } }, { kind: 'event', target: p.id, payload: { type: 'note', text: `Factory queue: ${p.assignmentId} goes to ${p.to}: ${p.reason}.` } },
        { kind: 'message', payload: { to: p.to, work: p.id, about: { offered: `${p.id}/${p.assignmentId}` }, text: `[software factory, automated, not Alex] ${p.id} ${p.assignmentId} (${p.kind}) was queued for ${sup(p.from)}, but ${p.from} is busy with another job, so it's yours: record it for your worker (assign a new round with supersedes ${p.assignmentId}, expectedVersion ${p.version}, owner ${sup(p.to)}) and brief it.${p.evidence ? ` Its record says: ${p.evidence}` : ''}` } },
        { kind: 'message', payload: { to: p.from, work: p.id, about: { offeredAway: `${p.id}/${p.assignmentId}`, fyi: true }, text: `[software factory, automated, not Alex] ${p.id} ${p.assignmentId} moved to ${p.to}: your worker is busy with another job. Nothing to do.` } }], by('factory (auto-dispatch)'));
      log(`offer ${p.id} ${p.assignmentId} -> ${p.to}`);
    } catch (e) { log(`offer ${p.id} refused: ${e.message}`); }
  }
  for (const p of dispatches(plan)) {
    const w = s.work[p.id], who = 'factory (auto-dispatch)';
    const cmds = [
      ...(p.owner ? [{ kind: 'update', target: p.id, payload: { stream: p.owner, ...(w.owner ? {} : { owner: p.owner }) } }] : []),
      // W-800: support work is a hotfix from its first round: the factory names its branch, so isHotfix holds before any PR.
      ...hotfixStamp(supportOf(s, p.id), w),
      { kind: 'event', target: p.id, payload: p.action === 'queue' ? { type: 'transition', to: 'queued' } : { type: 'request', request: 'dispatch' } },
      { kind: 'event', target: p.id, payload: { type: 'note', text: `Auto-dispatched to ${p.to}: ${p.reason}.` } },
    ];
    try { store.appendAll(cmds, by(who)); log(`dispatch ${p.id} -> ${p.to}`); } catch (e) { log(`dispatch ${p.id} refused: ${e.message}`); }
  }
  if (featureOn(store.state, config, 'routines')) {
    const r = routinePlan(views, config.routines, now(), store.state.toggles?.routines?.at);
    if (!r.create) once(`routines: ${r.reason}`);
    else try { const { id } = store.append({ kind: 'create', payload: r.create }, by('factory (routine)')); log(`routine ${r.name}: ${id}`); } catch (e) { once(`routine ${r.name} refused: ${e.message}`); }
  }
  // After allocating delivery, offer the next distinct Sentry search to a remaining healthy sandbox stream.
  const scout = fleet && scoutPlan(views, plan, { supervisors: config.routing.supervisors, drain: held, toldRequests, scout: config.scout }, now());
  if (!scout) return;
  if (scout.expire) try { store.append(scout.expire, by('factory (scout)')); log(`scout: ${scout.reason}`); } catch (e) { once(`scout expire ${scout.expire.target}: ${e.message}`); }
  else if (!scout.create) once(`scout: ${scout.reason}`);
  else try { const { id } = store.append({ kind: 'create', payload: scout.create }, by('factory (scout)')); log(`scout ${id} for ${scout.to}`); } catch (e) { log(`scout refused: ${e.message}`); }
}

function needsReviewTune(to, work) {
  if (!config.routing.supervisors[to]?.worker || !isCodex(config.routing.supervisors, to)) return;
  const want = codexReviewTuning(config, store.state.work[work]);
  const have = tuned[to] || { model: null, effort: null };
  return want.model !== have.model || want.effort !== have.effort ? want : null;
}

function idleReviewCanStart({ to, work, assignment, alreadyNotified }) {
  const want = needsReviewTune(to, work);
  if (want === undefined) return;
  if (retuning.has(to) || heldRequests.has(`${work}/${assignment}`)) return false;
  if (!want) return true;
  if (!lastPlan.some(p => p.to === to && p.action)) retune.set(to, { id: work, want, ...(alreadyNotified && { reviewReady: assignment }) });
  return false;
}

// W-891: a seat's agent flipped in config.json applies at the next tick, with no restart.
let configMtime = 0, failoverAt;
function refreshConfigAgents() {
  try {
    const at = statSync(join(ROOT, 'config.json')).mtimeMs, fo = store.state.failover || null;
    if (at === configMtime && (fo?.at || null) === failoverAt) return;
    configMtime = at; failoverAt = fo?.at || null;
    for (const label of refreshAgents(config, failedOver(JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')), fo))) log(`config: ${label}'s agent changed${fo ? ` (${failoverWay(fo).from} failed over to ${failoverWay(fo).to})` : ''}; it applies from this tick`);
  } catch (e) { once(`config re-read failed: ${e.message}`); }
}

async function inboxTick() {
  refreshConfigAgents();
  ingestInbox();
  autoDispatchTick();
  const seats = [...supervisors, config.routing.questionsRouter, ...Object.keys(config.roles || {}), ...(config.factory?.seats || []).map(s => s.label)];
  // W-578: a week-old message to a seat that is neither configured nor running (a retired pane) expires instead of waking it forever.
  if (fleet) for (const id of expiredMessages(store.state, { known: new Set([...seats, ...seatsOf(config).map(x => x.label), LEAD]), running: new Set([...(fleet.others || []), ...fleet.units.flatMap(u => [u.supervisor, u.worker])].filter(Boolean).map(a => a.label)), nowMs: Date.now() }))
    try { store.append({ kind: 'ack_message', target: id, payload: { outcome: 'expired' } }, by('factory (expired)')); log(`expired ${id} (to ${store.state.messages[id].to}): that seat is gone`); } catch (e) { once(`expire ${id}: ${e.message}`); }
  const since = store.state.legacy.notifier?.activatedAt;
  const checkIn = config.boardLead?.checkIn !== false ? { seat: LEAD, now: now() } : null;
  const triage = { seat: LEAD, since: LIVE_SINCE };
  const workers = Object.fromEntries(Object.entries(config.routing.supervisors).filter(([, s]) => s.worker).map(([sup, s]) => [s.worker, sup]));
  const developer = Object.entries(config.roles || {}).find(([, r]) => r === DEVELOPER_ROLE)?.[0];
  const hostHowTo = Object.fromEntries(Object.entries(config.routing.supervisors).filter(([, s]) => s.howTo).map(([l, s]) => [l, s.howTo]));
  const plan = inboxCommands(store.state, { ...skipped(), supervisors, seats, workers, hostHowTo, developer, developerSince: '2026-11-05T22:40:00.000Z', now: now(), workerSilentSince: '2026-11-06T17:45:00.000Z', workerSilentMs: config.notify?.workerSilentMs, router: config.routing.questionsRouter, cutoff: since, answersSince: config.notify?.answersSince || since, checkIn, triage, quietMs: config.notify?.quietWorkerMs, heldRequests, reviewCanStart: idleReviewCanStart, projectNotes, drainLiftSince: '2026-11-18T00:10:00.000Z' },
    fleet && { units: fleet.units, others: fleet.others, now: Date.now(), watches, quiet, drain, retuning, drainRead, health, stop: hardStops, recycleBlocked, hardStop: RC.hardStop,
      dispatch: Date.now() - fleetReadAt <= 2 * config.poll.fleetMs ? dispatchObservation : null });
  watches = { ...plan.watches, blockedAlerts: watches.blockedAlerts }; // the blocked-alert episodes are blockedAlertTick's (W-995)
  for (const c of plan.cmds) { store.append(c, by('factory')); log(`message -> ${c.payload.to}: ${JSON.stringify(c.payload.about)}`); }
  const sessions = Object.fromEntries([...(fleet?.others || []), ...(fleet?.units || []).flatMap(u => [u.supervisor, u.worker].filter(Boolean))].map(a => [a.label, a.session]));
  for (const w of wakePlan(store.state, woken, Date.now(), config.notify?.reminderMs, sessions)) {
    const r = await wake({ ...w, agent: seatAgent(config, w.seat), waitForInput: waitsForInput(config, w.seat) }).catch(e => ({ ok: false, reason: e.message }));
    if (r.ok) { woken[w.seat] = { at: Date.now(), ids: w.ids, reminded: w.reminder, session: r.session }; log(`woke ${w.seat}${w.reminder ? ' (reminder)' : ''}`); }
    else if (!/ is (working|blocked|unknown|not interactive-ready|holding unsent input)/.test(r.reason || '')) once(`wake ${w.seat} refused: ${r.reason}`); // a busy seat retries quietly; anything else is named (W-565)
  }
  try { notifierSaved = saveNotifierCache(NOTIFIER_CACHE, { watches, woken }, notifierSaved); } catch (e) { once(`notifier cache: ${e.message}`); }
}

// Marking PRs ready waits on GitHub; on its own loop so a slow GitHub never holds up messages and wakes (W-199).
const readyTick = () => autoReadyTick(store, gh, { standing: config.prReady?.enabled ? config.prReady.standing : null, isMutation: w => trackOf(w, skipped()) === 'excluded', now, log: once });

// A stranded record (fixes/review with nothing live or pending) gets one heal after a grace period, so a seat mid-way
// through recording a step isn't overtaken (W-208 follow-up).
const strandedSince = {};
function healTick() {
  const t = Date.now();
  // W-991: a supervisor holding a fixes request that a later round settled hears it before it briefs a worker.
  const sups = config.routing?.supervisors || {};
  for (const r of settledRequests(store.state.work, l => sups[l]?.worker || null)) {
    const key = `${r.work}/${r.request}`;
    if (Object.values(store.state.messages).some(m => m.about?.settledRequest === key)) continue;
    apply([{ kind: 'message', payload: { to: r.to, work: r.work, about: { settledRequest: key }, text: `[software factory, automated, not Alex] ${key} needs no worker: ${r.findings.map(f => `${f.id} is ${f.status}${f.note ? ` (${f.note})` : ''}`).join('; ')}. Decline ${r.request} with that note; it settles only its own findings, so later ones stay with their own round. If your worker already started on it, stop it before it writes and tell it why.` } }], 'factory');
  }
  for (const w of Object.values(store.state.work)) {
    // Only open PRs on a stream: a closed PR's record is the merge/close path's, a trusted review is Alex's to rerun.
    if (!stranded(w, new Date(t).toISOString()) || trackOf(w, skipped()) !== 'stream' || openPrs.get(w.links?.pr)?.state !== 'OPEN'
      || waitsOnQuestion(w, derivedCtx(store.state, w.id)) || derivedCtx(store.state, w.id).samePr.length // only findings held on a question wait on its answer
      || heldReviewed(w, { ...derivedCtx(store.state, w.id), now: new Date(t).toISOString() })) { delete strandedSince[w.id]; continue; } // its gate, not a review, holds it (W-728)
    strandedSince[w.id] ??= Math.min(t, Date.parse(w.updatedAt) || t); // its last change, so a server restart doesn't restart the grace (W-511)
    if (t - strandedSince[w.id] < (config.notify?.strandedGraceMs ?? 600000)) continue;
    apply([{ kind: 'event', target: w.id, payload: { type: 'heal', isDraft: openPrs.get(w.links?.pr)?.isDraft ?? null } }], 'factory (heal)');
    log(`healed ${w.id} (${w.phase})`); delete strandedSince[w.id];
  }
}

/** task id → every task below it, from the project trees (a PR may link a subtask of a task it owns, W-519). */
function subtasksOf(trees = {}) {
  const kids = new Map(); for (const nodes of Object.values(trees)) for (const n of nodes) kids.set(n.parent, [...(kids.get(n.parent) || []), n.id]);
  const below = id => (kids.get(id) || []).flatMap(k => [k, ...below(k)]);
  return new Map([...kids.keys()].map(id => [id, below(id)]));
}

async function projectsTick() {
  if (DRY) return;
  const planning = inferRoots(await readPlanning(undefined, undefined, planBranches(store.state.work)), store.state.work), trees = { ...projectsRead.trees };
  for (const p of planning.filter(p => !['Archived', 'Complete'].includes(p.readme.status))) for (const root of projectRoots(p))
    try { trees[root] = await readTree(root); } catch (e) { once(`project tree ${p.slug}: ${e.message}`); }
  // Phase D: everyone's open PRs in the team repos, read-only, so a teammate's PR shows on its project task.
  const teamPrs = await readTeamPrs(config.projects?.teamRepos || ['built-rails'], config.githubOwner).catch(e => { once(`team PRs: ${e.message}`); return projectsRead.teamPrs || []; });
  projectsRead = { planning, trees, teamPrs, readAt: now() };
  // Phase C: a planning job for each project the factory is about to work that has no plan on main yet.
  if (config.projects?.planningJobs) for (const c of triageCreates(buildProjects({ ...projectsRead, works: store.state.work, prs: ownPrs, me: config.githubLogin, meName: config.teamworkName }).projects, store.state.work, config.projects))
    try { const { id } = store.append({ kind: 'create', payload: c }, by('factory (projects)')); log(`planning job ${id}: ${c.title}`); } catch (e) { log(`planning job refused: ${e.message}`); }
  // W-822: the planning PR's merge waits for code-complete, then it is Alex's.
  for (const c of planningMergeWaits(buildProjects({ ...projectsRead, works: store.state.work, prs: ownPrs, me: config.githubLogin, meName: config.teamworkName }).projects, store.state.work))
    try { store.append(c, by('factory (projects)')); } catch (e) { log(`planning merge wait ${c.target} refused: ${e.message}`); }
  writeFileSync(PROJECTS_CACHE, JSON.stringify(projectsRead));
  log(`projects: ${planning.length} read, ${Object.keys(trees).length} trees`);
  // Phase 2: a spec edit during a job on an enabled project becomes its follow-up; the job's brief and pin stand.
  // One record's follow-up lands whole or not at all: its message is what marks it told.
  const follow = specFollowUps(store.state, specRead(), { slugs: config.projects?.specFollowUps || [] }), byRecord = new Map();
  for (const c of follow) { const id = c.target || c.payload.work; byRecord.set(id, [...(byRecord.get(id) || []), c]); }
  for (const [id, cmds] of byRecord)
    try { store.appendAll(cmds, by('factory (spec)')); log(`spec follow-up ${cmds.at(-1).payload.about.specDelta}`); } catch (e) { log(`spec follow-up ${id} refused: ${e.message}`); }
}

// W-501: a PR's CircleCI check that fails on main by name is compared test by test with main's latest finished run.
// A finished run never changes, so a PR head's jobs are read once; main's are re-read every 10 minutes.
const ciRuns = new Map();
async function ciRun(key, read, ttl = Infinity) {
  const hit = ciRuns.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.jobs;
  const jobs = await read();
  if (jobs) ciRuns.set(key, { jobs, at: Date.now() });
  return jobs;
}
// On-demand Brakeman (Alex 11-16): only when a built-rails PR into main fails Audit and no open record tracks Audit as red
// on main, Brakeman runs on the host for main's head and the PR's head (one run at a time, cached per commit) and the
// warnings are compared. Never on a timer, never in a sandbox.
const audits = new Map();
let auditChain = Promise.resolve();
function audited(sha) {
  if (audits.has(sha)) return audits.get(sha).result;
  const entry = { result: null }; audits.set(sha, entry);
  auditChain = auditChain.then(() => runBrakeman({ checkout: join(homedir(), 'Code/repos/built-rails-a'), sha, cacheDir: join(ROOT, 'data/audit'), log })
    .then(r => { entry.result = r; log(`audit ${sha.slice(0, 7)}: ${r.warnings.length} Brakeman warning(s) in ${Math.round(r.durationMs / 1000)}s`); }, e => { entry.result = { error: e.message }; log(`audit ${sha.slice(0, 7)} failed: ${e.message}`); }));
  return null;
}
async function compareAudit(health, ciCompare) {
  if (config.audit?.auto === false || DRY) return;
  const key = `ci:built-rails:${AUDIT_CHECK}`;
  if (Object.values(store.state.work).some(w => !TERMINAL.includes(w.phase) && [w.source?.key, ...(w.aliases || [])].includes(key))) return;
  const wanting = [...health].filter(([k, h]) => k.startsWith('built-rails:') && h.base === 'main' && h.failing.includes(AUDIT_CHECK));
  if (!wanting.length) return;
  const git = await mainGit('built-rails'), main = git && (await git('rev-parse', 'origin/main')).stdout.trim();
  const onMain = main && audited(main);
  for (const [k, h] of wanting) {
    const set = c => { if (!ciCompare.has(k)) ciCompare.set(k, {}); ciCompare.get(k)[AUDIT_CHECK] = c; };
    const pr = audited(h.head);
    if (pr?.error || onMain?.error) continue; // a run that failed decides nothing: the name match stands
    // Until both runs are in, the failure waits rather than opening a fixes round on a guess (W-520).
    if (!pr || !onMain) { set({ verdict: 'pending', prOnly: [], shared: [] }); continue; }
    let c = compareWarnings(pr.warnings, onMain.warnings);
    if (c.verdict === 'ours') {
      // Warnings gone from main may predate the branch: Brakeman where it left main tells "merge main" from "fix it".
      const base = (await git('merge-base', main, h.head).catch(() => null))?.stdout.trim(), atBase = base && audited(base);
      if (base && !atBase) { set({ verdict: 'pending', prOnly: [], shared: [] }); continue; }
      if (atBase && !atBase.error) c = compareWarnings(pr.warnings, onMain.warnings, atBase.warnings);
    }
    set(c);
  }
}

// The files a PR's branch changed and the files main changed since the branch point (W-532), per head and main commit.
const branchFileCache = new Map();
async function branchFiles(repo, head) {
  const git = await mainGit(repo);
  if (!git) return null;
  try {
    const main = (await git('rev-parse', 'origin/main')).stdout.trim(), key = `${repo}@${head}@${main}`;
    if (branchFileCache.has(key)) return branchFileCache.get(key);
    await git('cat-file', '-e', `${head}^{commit}`).catch(() => git('fetch', '-q', 'origin', head));
    const base = (await git('merge-base', main, head)).stdout.trim(), names = async (a, b) => (await git('diff', '--name-only', a, b)).stdout.split('\n').filter(Boolean);
    const files = { prFiles: await names(base, head), mainFiles: await names(base, main) };
    branchFileCache.set(key, files);
    return files;
  } catch (e) { once(`branch files ${repo}@${head.slice(0, 7)}: ${e.message}`); return null; }
}

// W-598: each red CircleCI job's failing tests at the PR head, for the CI finding (read once per head, cached).
// W-883: CircleCI's failure message per failing test, read with the tests and put on the CI finding.
const ciMessages = new Map();
async function readCiTests(health, prs, owner) {
  const out = new Map();
  if (!circleReady()) return out;
  for (const [key, h] of health) {
    const [repo, n] = key.split(':'), branch = prs.get(`${repo}-${n}`)?.branch, red = h.failing.filter(circleCheck);
    if (!branch || !red.length) continue;
    try {
      const jobs = await ciRun(`gh/${owner}/${repo}@${h.head}`, () => readJobFailures(`gh/${owner}/${repo}`, branch, h.head));
      if (jobs) out.set(key, Object.fromEntries(red.filter(f => jobs.has(f)).map(f => [f, jobs.get(f).tests])));
      if (jobs) ciMessages.set(key, Object.assign({}, ...red.filter(f => jobs.has(f)).map(f => jobs.get(f).messages || {})));
    } catch (e) { once(`circleci tests ${key}: ${e.message}`); }
  }
  return out;
}
async function compareCi(health, mainFailing, prs, owner) {
  const out = new Map();
  if (!circleReady()) return out;
  const tracked = trackedRedOnMain(store.state);
  for (const [key, h] of health) {
    const [repo, n] = key.split(':'), slug = `gh/${owner}/${repo}`, branch = prs.get(`${repo}-${n}`)?.branch;
    const checks = checksToCompare(h.failing, repo, mainFailing.get(repo) || [], tracked);
    if (h.base !== 'main' || !branch || !checks.length) continue;
    try {
      const pr = await ciRun(`${slug}@${h.head}`, () => readJobFailures(slug, branch, h.head));
      const main = await ciRun(`${slug}@main`, () => readJobFailures(slug, 'main'), 600000) || new Map();
      if (!pr) continue;
      let cmp = Object.fromEntries(checks.map(f => [f, compareCheck(pr.get(f), main.get(f))]));
      // Failures main may have fixed since the branch point (W-532): the files each side changed decide it.
      if (Object.values(cmp).some(c => ['unknown', 'ours'].includes(c.verdict))) {
        const files = await branchFiles(repo, h.head);
        if (files) cmp = Object.fromEntries(Object.entries(cmp).map(([f, c]) => [f, withStaleness(c, pr.get(f), files)]));
      }
      out.set(key, cmp);
    } catch (e) { once(`circleci ${key}: ${e.message}`); }
  }
  return out;
}

// Conversation comments count from here (W-219): 11-05 catches #8577's codex finding without reopening older threads.
const COMMENTS_FROM = '2026-11-05T00:00:00.000Z';
let lastAudit = 0, contradictionsDue = false;
async function githubTick() {
  try {
    const owner = config.githubOwner, s = store.state;
    const tracked = [...new Set(Object.values(s.work).filter(w => !TERMINAL.includes(w.phase)).map(w => recordPrKey(w, owner)).filter(Boolean))];
    const { lines, own } = await readPrLines({ owner, tracked, ignore: config.ignoreRepos || [] });
    const { prs, heads } = projectPrs(lines, own);
    ownPrs = prs;
    const health = await readPrHealth([...own], owner, undefined, config.githubLogin, COMMENTS_FROM);
    prBodyTasks = new Map([...health].filter(([, h]) => h.bodyTasks).map(([k, h]) => [k, h.bodyTasks]));
    // W-883: the checks red at each own PR's head, for its card.
    prChecks = new Map([...health].map(([k, h]) => [`https://github.com/${owner}/${k.replace(':', '/pull/')}`, { head: h.head, failing: h.failing, links: h.failingLinks || {} }]));
    const main = await readMain([...new Set([...own].map(k => k.split(':')[0]))], owner).catch(e => { once(`main CI read: ${e.message}`); return new Map(); });
    const mainGreen = new Map([...main].map(([r, m]) => [r, m.head])), mainFailing = new Map([...main].map(([r, m]) => [r, m.failing])), mainPassing = new Map([...main].map(([r, m]) => [r, m.passing]));
    const ciCompare = await compareCi(health, mainFailing, prs, owner), ciTests = await readCiTests(health, prs, owner);
    await compareAudit(health, ciCompare);
    // Ancestry is read here and logged on the row, so a replay never asks GitHub; a failed read retries next tick.
    const ancestry = new Map();
    if (now() >= REVIEW_CAP_FROM) for (const a of ancestryWanted(s, heads, owner)) try {
      // W-593: with the PR's base known, the read also measures growth since the reviewed head (limits from config.internalReview).
      const prBase = prs.get(recordPrKey(s.work[a.id], owner)?.replace(':', '-'))?.base;
      ancestry.set(a.id, prBase ? { base: a.base, ...await readGrowth(owner, a.repo, prBase, a.base, a.head, config.internalReview?.regrow) } : { base: a.base, status: await readCompare(owner, a.repo, a.base, a.head) });
    } catch (e) { once(`compare ${a.id}: ${e.message}`); }
    apply([...headCommands(s, heads, { owner, now: now(), standingWaiver: config.standingWaiver, ancestry }), ...healthCommands(s, health, { owner, now: now(), ...skipped(), mainGreen, mainFailing, mainPassing, ciTests, ciMessages, ciCompare, subtasks: subtasksOf(projectsRead.trees), branches: new Map([...prs].map(([id, p]) => [id, p.branch])) })], 'github');
    apply(sourceCommands(store.state, prs, 'pr', parseAcs, skipped()), 'poller');
    // DQ-332 a: follow each CircleCI rerun a flake verdict named; green confirms it, red reopens the finding.
    if (featureOn(store.state, config, 'ciRerun') && circleReady()) for (const d of rerunsDue(store.state)) try {
      const f = store.state.work[d.work].findings.find(x => x.id === d.finding), v = rerunVerdict(f, await readPipeline(d.id));
      if (v) apply([{ kind: 'event', target: d.work, payload: v }], 'circleci (rerun)');
    } catch (e) { once(`rerun ${d.work} ${d.finding} (${d.id}): ${e.message}`); }
    // Hourly audit: anything the read saw that no record holds is a gap in the factory, so the factory developer hears of it.
    if (Date.now() - lastAudit >= 3600000) {
      lastAudit = Date.now();
      contradictionsDue = true;
      const dev = Object.entries(config.roles || {}).find(([, r]) => r === DEVELOPER_ROLE)?.[0];
      const told = new Set(Object.values(store.state.messages).map(m => m.about?.missed).filter(Boolean));
      const missed = auditMissed(store.state, own, health, { owner, ...skipped(), prs, now: now() }).filter(m => !told.has(`${m.key}/${m.id}`));
      log(`audit: ${missed.length} missed`);
      for (const m of missed) if (dev) apply([{ kind: 'message', payload: { to: dev, about: { missed: `${m.key}/${m.id}` }, text: `[software factory, automated, not Alex] Audit: ${m.id === 'pr' ? `own PR ${m.key} has no live record` : `${m.key} feedback from ${m.by} was read but no record holds it: ${m.url}`}. Find why the factory missed it, fix that red-first, then make sure the item reaches its owner.` } }], 'factory (audit)');
    }
    // PR states for the page and merge close: every PR a live record links.
    // Open thread requests' PRs too: a merge closes their record, and the request must still see it (dismissal).
    const links = [...new Set([...watchedPrs(store.state.work, Object.fromEntries(sourceIndex(store.state))), ...holdReleases(store.state.work, owner).urls,
      ...Object.values(store.state.threads).filter(t => ['requested', 'failed'].includes(t.status)).map(t => t.pr)])];
    openPrs = new Map((await readPrs(links)).map(p => [p.url, p]));
    prsReadAt = Date.now();
    reviewTick();
    healTick();
    // W-571: a PR closed unmerged takes its record out of the approval wait; the factory lead hears.
    for (const c of closedPrAsks(store.state.work, openPrs, store.state.questions)) try { store.append(c, by('factory (closed PR)')); log(`asked Alex about ${c.payload.work}: its PR closed unmerged`); } catch (e) { once(`closed PR ask ${c.payload.work}: ${e.message}`); }
    for (const x of closedPrWithdrawals(store.state.work, openPrs))
      try { store.append(x.cmd, { ...by('factory (closed PR)'), prState: { url: x.pr, state: 'CLOSED' } }); log(`withdrew ${x.work}: its PR closed unmerged`);
        apply([{ kind: 'message', payload: { to: LEAD, work: x.work, about: { closedPr: x.work }, text: `[software factory, automated, not Alex] ${x.work}: its PR ${x.pr} was closed on GitHub without merging, so the factory withdrew the record from the approval wait. Reopen it if the work still matters.` } }], 'factory'); }
      catch (e) { once(`closed PR ${x.work}: ${e.message}`); }
    try { const n = syncStandards(); if (n.length) log(`standards mirrored: ${n.join(', ')}`); } catch (e) { log(`standards: ${e.message}`); }
    apply(skipNotes(store.state.work, skipped()), 'factory (skip)');
    await mergeTick();
    await productionTick().catch(e => once(`production check: ${e.message}`));
    holdTick();
    // After merge-close, so a merge it just closed is not reported. Once per (kind, record), to the factory lead (W-317).
    if (contradictionsDue) {
      contradictionsDue = false;
      const lead = LEAD, told = new Set(Object.values(store.state.messages).map(m => m.about?.contradiction).filter(Boolean));
      const found = contradictions(store.state, { prState: u => openPrs.get(u)?.state || null, now: now(), parkedOf: id => derivedCtx(store.state, id, { prState: u => openPrs.get(u)?.state || null, owner: config.githubOwner }).parked }).filter(c => !told.has(c.key));
      log(`audit: ${found.length} contradictions`);
      for (const c of found) apply([{ kind: 'message', payload: { to: lead, work: c.id, about: { contradiction: c.key }, text: `[software factory, automated, not Alex] Contradiction on ${c.id} (${c.kind}): ${c.evidence}. Next: ${c.next}.` } }], 'factory (audit)');
    }
    await syncResolvedThreads(store, gh, now, { me: config.githubLogin, prState: u => openPrs.get(u)?.state || null });
    // Read fresh each tick, so a dashboard flip or a config.json edit applies with no restart (W-639, W-640, W-885).
    const fresh = (() => { try { return JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')); } catch { return {}; } })();
    await syncQuestionPosts(store, { gh, tw: { post: postTaskComment, comments: taskComments } }, now, { me: config.githubLogin, enabled: featureOn(store.state, fresh, 'decisionRouting'), prState: u => openPrs.get(u)?.state || null, log: once });
    await alexReviewTick();
  } catch (e) { log(`github: ${e.message}`); }
}

// W-874 (Alex 12-07): the week's support escalation dev on every ready support PR, asked for on weekdays while unset.
// Off by default: with config.escalation.enabled false it only logs who it would request.
async function escalationTick(prs) {
  const s = store.state, t = now();
  const escalationOn = featureOn(s, config, 'escalation'), ask = escalationAsk(s, t, escalationOn);
  if (ask) apply([ask], 'factory (escalation)');
  const open = currentDev(s.escalationDev, t) && openEscalationAsk(s, t);
  if (open) apply([{ kind: 'question_close', target: open, payload: { note: `Set: ${s.escalationDev.login} (by ${s.escalationDev.by}).` } }], 'factory (escalation)');
  const byWork = new Map(Object.values(s.work).filter(w => w.links?.pr).flatMap(w => { const p = prs.find(x => x.url === w.links.pr); return p ? [[w.id, p]] : []; }));
  for (const r of escalationPlan(s, byWork, { isSupport: id => supportOf(s, id), now: t })) {
    if (!escalationOn || DRY) { once(`escalation (off): would request ${r.login} on ${r.pr} (${r.work})`); continue; }
    const ok = await requestReview(r.pr, r.login).catch(e => { log(`escalation ${r.login} on ${r.pr}: ${e.message}`); return false; });
    if (ok) apply([{ kind: 'event', target: r.work, payload: { type: 'escalation_requested', login: r.login, pr: r.pr } }], 'factory (escalation)');
    else once(`escalation ${r.login} on ${r.pr}: GitHub doesn't show the request after the call`);
  }
}

// W-426 (Alex, 11-11): re-request a non-approving reviewer once the author answered them and the head moved, once
// per round, 2 hours after their review at the earliest and 3 per tick (W-816). Off by default: with config.rerequest.enabled false it only logs who it would ask.
async function rerequestTick() {
  const s = store.state, urls = [...new Set(Object.values(s.work).filter(w => w.links?.pr && !TERMINAL.includes(w.phase) && trackOf(w, skipped()) !== 'excluded').map(w => w.links.pr))]
    .filter(u => openPrs.get(u)?.state === 'OPEN');
  // Its own loop, reading 8 PRs at a time, so 50-odd PR reads never hold up githubTick's ready marks and releases (W-428).
  const prs = [];
  for (let i = 0; i < urls.length; i += 8)
    for (const p of await Promise.all(urls.slice(i, i + 8).map(u => reviewState(u).catch(e => { once(`review state ${u}: ${e.message}`); return null; }))))
      if (p?.open && p.author === config.githubLogin) prs.push(p);
  await escalationTick(prs);
  const skippedRe = [], plan = rerequestPlan(s.work, prs, { maxAgeMs: (config.rerequest?.maxAgeDays ?? 7) * 86400000, coolMs: (config.rerequest?.cooldownHours ?? 2) * 3600000, limit: config.rerequest?.perTick ?? 3, skipped: skippedRe });
  for (const k of skippedRe) onceKey(`re-request skip ${k.pr} ${k.reviewer} ${k.reviewAt}`, `re-request skipped: ${k.reviewer} on ${k.pr} (${k.work}, round ${k.reviewAt}): ${k.why}`);
  for (const r of plan) {
    if (!featureOn(store.state, config, 'rerequest') || DRY) { once(`re-request (off): would re-request ${r.reviewer} on ${r.pr} (${r.work}, ${r.state} at ${r.reviewAt})`); continue; }
    const ok = await requestReview(r.pr, r.reviewer).catch(e => { log(`re-request ${r.reviewer} on ${r.pr}: ${e.message}`); return false; });
    if (ok) apply([{ kind: 'event', target: r.work, payload: { type: 'reviewer_rerequested', reviewer: r.reviewer, reviewAt: r.reviewAt, head: r.head, state: r.state } }], 'factory (re-request)');
    else once(`re-request ${r.reviewer} on ${r.pr}: GitHub doesn't show the request after the call`);
  }
}

// A record whose PR merged (or a task whose every PR merged) closes as merged, re-verified on a fresh read. Teamwork stays human.
async function mergeTick() {
  if (!config.mergeClose?.enabled) return;
  const s = store.state;
  const candidates = (state, prState, records) => mergeCloses(state.work, Object.fromEntries(sourceIndex(state)), {
    prState, openQuestions: id => derivedCtx(state, id).openQuestions, track: w => trackOf(w, skipped()),
  }, records);
  for (const c of candidates(s, u => openPrs.get(u)?.state)) {
    if (c.raise) {
      if (!Object.values(s.messages).some(m => m.about?.mergedPartial === c.id))
        apply([{ kind: 'message', payload: { to: 'local-head', work: c.id, about: { mergedPartial: c.id }, text: `[software factory] ${c.id}'s PR ${c.prs.join(', ')} merged, but the record covers work beyond it (coverage ${s.work[c.id].coverage?.state}), so it stays open. Ask Alex whether it's done.` } }], 'factory');
      continue;
    }
    const prs = await readPrs(c.prs);
    const current = store.state;
    const [verified] = candidates(current, url => prs.find(p => p.url === url)?.state, [current.work[c.id]]);
    if (!verified) continue;
    const cmds = mergeCommands(verified, prs, current.questions, supportOf(current, c.id));
    if (cmds.length) try { store.appendAll(cmds, by('poller (merged)')); } catch (e) { once(`merge ${c.id}: ${e.message}`); }
  }
}

// W-800 (Alex 12-04: "They might think it's live because it got merged, but it isn't"): a merged support fix is live only on production.
async function productionTick() {
  const s = store.state, releases = new Map();
  for (const c of productionChecks(s.work, id => supportOf(s, id), Date.now())) {
    const prs = await readPrs(c.prs).catch(() => []);
    if (prs.length !== c.prs.length) continue;
    const read = await Promise.all(prs.map(async p => {
      const [, owner, repo] = /github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(p.url) || [];
      if (targetsProduction(p.base)) return { url: p.url, base: p.base, on: true };
      // A compare GitHub couldn't answer is no reading: skip the record this tick rather than call the fix not live.
      const contains = async base => ['behind', 'identical'].includes(await readCompare(owner, repo, base, p.mergeCommit));
      try {
        if (!p.mergeCommit) return null;
        if (await contains(PRODUCTION)) return { url: p.url, base: p.base, on: true };
        // W-808: an open release PR into production that already holds the fix carries it; no backport.
        releases.has(repo) || releases.set(repo, readOpenPrsInto(owner, repo, PRODUCTION));
        for (const r of await releases.get(repo)) if (await contains(r.head)) return { url: p.url, base: p.base, on: false, release: r.url };
        return { url: p.url, base: p.base, on: false };
      } catch { return null; }
    }));
    if (read.includes(null)) { once(`production check ${c.id}: GitHub compare unread`); continue; }
    apply([{ kind: 'event', target: c.id, payload: { type: 'production', prs: read } }], 'poller (production)');
    const off = prs.filter((p, i) => needsBackport(read[i]));
    if (off.length && !c.backport) try { const { id } = store.append({ kind: 'create', payload: backportCreate(s.work[c.id], off[0], { two: twoGates(s) }) }, by('factory (production)')); log(`backport ${id} for ${c.id}`); } catch (e) { once(`backport ${c.id}: ${e.message}`); }
    if (!read.every(p => p.on) && !Object.values(store.state.messages).some(m => m.about?.offProduction === c.id))
      apply([{ kind: 'message', payload: { to: 'local-head', work: c.id, about: { offProduction: c.id }, text: `[software factory] ${c.id} is support work whose PR merged into ${read.filter(p => !p.on).map(p => `${p.base} (${p.url})`).join(', ')}, not production: the customer does not have the fix, though it reads as merged. Tell Alex; ${off.length ? (c.backport ? 'it already has a backport record (W-800).' : 'the factory queued a production backport record for it (W-800).') : `it rides ${[...new Set(read.map(p => p.release).filter(Boolean))].join(', ')} into production, so no backport: it is live once that release merges (W-808).`}` } }], 'factory');
  }
}

// A hold past its review date tells its reviewer once per date; the hold stays until someone triages it (W-317).
function reviewTick() {
  for (const d of reviewsDue(store.state.work, now(), { lead: LEAD })) {
    const key = `${d.id}/${d.by}`;
    if (Object.values(store.state.messages).some(m => m.about?.reviewDue === key)) continue;
    const text = `[software factory, automated, not Alex] ${d.id}'s hold ${d.deferred ? `(deferred to ${d.deferred}, with no review date of its own) has been held two weeks, to ${d.by}` : `was due for review on ${d.by}`}. Look again: re-triage it (ready, a new reviewBy, untilMerged/untilAnswered, deferredTo, or close). The board has not released it.`;
    // W-785: the factory lead hears of every overdue hold too, so one its reviewer doesn't act on still gets acted on.
    apply([...new Set([d.reviewer, LEAD])].map((to, i) => ({ kind: 'message', payload: { to, work: d.id, about: i ? { reviewDueLead: key } : { reviewDue: key }, text } })), 'factory (hold review)');
  }
}

// A record held until a PR merges (W-292) is released on the merge, and the factory lead re-triages it.
function holdTick() {
  const lead = Object.entries(config.roles || {}).find(([, r]) => r === LEAD_ROLE)?.[0];
  const { released, closed, waitsMerged, waitsClosed } = holdReleases(store.state.work, config.githubOwner, u => openPrs.get(u)?.state || null);
  // W-436: a record-level wait on a PR clears when it merges; its parker hears either way.
  for (const { id, pr, to } of waitsMerged)
    apply([{ kind: 'event', target: id, payload: { type: 'wait', clear: true, evidence: `${pr} merged (GitHub)` } },
      { kind: 'message', payload: { to: to || lead, work: id, text: `[software factory, automated, not Alex] ${id}: ${pr} merged, so its wait is cleared. Act on it now (close it, resume it, or re-triage).` } }], 'poller (hold)');
  for (const { id, pr, to } of waitsClosed) {
    const key = `${id}/${pr}/wait`;
    if (!Object.values(store.state.messages).some(m => m.about?.holdClosed === key))
      apply([{ kind: 'message', payload: { to: to || lead, work: id, about: { holdClosed: key }, text: `[software factory, automated, not Alex] ${id}: it waits on ${pr}, which closed without merging, so the wait will never clear. Re-point or close it.` } }], 'poller (hold)');
  }
  for (const { id, pr } of closed) {
    const key = `${id}/${pr}`;
    if (lead && !Object.values(store.state.messages).some(m => m.about?.holdClosed === key))
      apply([{ kind: 'message', payload: { to: lead, work: id, about: { holdClosed: key }, text: `[software factory, automated, not Alex] ${id}: ${pr} closed without merging, so its hold will never release; re-triage it.` } }], 'poller (hold)');
  }
  for (const { id, pr } of released)
    apply([{ kind: 'event', target: id, payload: { type: 'hold_released', pr } },
      ...(lead ? [{ kind: 'message', payload: { to: lead, work: id, text: `[software factory, automated, not Alex] ${id}: ${pr} merged, so its hold is released. Re-triage it.` } }] : [])], 'poller (hold)');
}

// A record held on a question is released when Alex answers it; one closed unanswered goes back to the factory lead.
function questionHoldTick() {
  const lead = Object.entries(config.roles || {}).find(([, r]) => r === LEAD_ROLE)?.[0];
  const { released, closed } = questionHolds(store.state.work, store.state.questions);
  for (const { id, question } of closed) {
    const key = `${id}/${question}`;
    if (lead && !Object.values(store.state.messages).some(m => m.about?.holdClosed === key))
      apply([{ kind: 'message', payload: { to: lead, work: id, about: { holdClosed: key }, text: `[software factory, automated, not Alex] ${id}: ${question} was closed without an answer, so its hold will never release. Re-point it (triage untilAnswered: the question that replaced it) or re-triage.` } }], 'factory (hold)');
  }
  for (const { id, question } of released)
    apply([{ kind: 'event', target: id, payload: { type: 'hold_released', question } },
      ...(lead ? [{ kind: 'message', payload: { to: lead, work: id, text: `[software factory, automated, not Alex] ${id}: Alex answered ${question}, so its hold is released. Re-triage it.` } }] : [])], 'factory (hold)');
}

// A trusted review of someone else's PR finishes on Alex's own submitted review, or the PR closing first.
async function alexReviewTick() {
  for (const w of Object.values(store.state.work).filter(x => x.reviews?.some(r => r.forAlex) && !TERMINAL.includes(x.phase) && x.links?.pr)) {
    try {
      const mine = (await gh.reviews(w.links.pr)).filter(r => r.login === config.githubLogin && r.state !== 'PENDING' && r.at && r.at > w.createdAt).at(-1);
      const pr = openPrs.get(w.links.pr);
      if (mine) apply([{ kind: 'event', target: w.id, payload: { type: 'alex_review_seen', review: { state: mine.state, at: mine.at, url: mine.url || null } } }], 'poller (GitHub reviews)');
      else if (pr && ['MERGED', 'CLOSED'].includes(pr.state)) apply([{ kind: 'event', target: w.id, payload: { type: 'alex_review_seen', closedAs: pr.state } }], 'poller (GitHub reviews)');
    } catch (e) { log(`review check ${w.id}: ${e.message}`); }
  }
}

const parents = new Map();
async function teamworkTick() {
  try {
    const tasks = projectTasks(await readTasks(), process.env.TEAMWORK_SITE, config.support?.projects);
    taskDue = new Map([...tasks.values()].filter(t => t.due).map(t => [t.ref, t.due]));
    apply(sourceCommands(store.state, tasks, 'teamwork', parseAcs), 'poller');
  }
  catch (e) { log(`teamwork: ${e.message}`); }
  // Each record's project, for the page's "waiting on you" breakdown.
  try {
    const ids = [...new Set(Object.values(store.state.work).filter(w => !TERMINAL.includes(w.phase)).map(taskIdOf).filter(Boolean))];
    apply(projectCommands(store.state, await readTopParents(ids, parents)), 'teamwork');
  } catch (e) { log(`projects: ${e.message}`); }
  // Comments on a record's Teamwork task are feedback like a PR's. ponytail: records with no head yet aren't read.
  try {
    const live = Object.values(store.state.work).filter(w => !TERMINAL.includes(w.phase) && w.head && taskIdOf(w));
    const said = await readTaskFeedback([...new Set(live.map(taskIdOf))], COMMENTS_FROM);
    apply(live.filter(w => said.get(taskIdOf(w))?.length).flatMap(w => {
      const payload = { head: w.head, conflict: false, failing: [], comments: said.get(taskIdOf(w)) };
      return observeHealth(w, payload, { now: now(), by: 'teamwork' }) === w ? [] : [{ kind: 'observe_health', target: w.id, payload, ctx: { now: now(), by: 'teamwork' } }];
    }), 'teamwork');
  } catch (e) { log(`task comments: ${e.message}`); }
}

// A working worker's screen with digits and symbols stripped: spinners and timers change, a stuck screen doesn't.
async function fleetTick() {
  try {
    fleet = await readFleet(store.state.legacy.pairs);
    keepSandboxes(fleet.units, workersOf());
    fleetReadAt = Date.now();
    // A seat started by hand has no herdr agent name, and `herdr agent prompt <seat>` finds agents by name (W-495).
    for (const r of seatRenames(seatsOf(config), [...fleet.others, ...fleet.units.flatMap(u => [u.supervisor, u.worker].filter(Boolean))]))
      await herdrRaw('agent', 'rename', r.ref, r.name).then(() => log(`named ${r.label}'s agent ${r.name}`), e => once(`naming ${r.label}: ${e.message}`));
    // The agent herdr sees in the pane, kept beside the configured one so a switched stream is rebuilt (W-1232).
    for (const u of fleet.units) if (u.worker) { u.worker.running = u.worker.agent || null; u.worker.agent = agentOf(config, u.worker.label); }
    for (const u of fleet.units) {
      if (u.worker?.status !== 'working') { delete quiet[u.id]; delete screens[u.id]; continue; }
      const stdout = await run('herdr', ['pane', 'read', u.worker.ref, '--source', 'visible', '--lines', '40'], { timeout: 5000 }).then(r => r.stdout, () => null);
      if (stdout == null) continue;
      const h = createHash('sha1').update(stdout.replace(/[^A-Za-z]+/g, '')).digest('hex');
      if (screens[u.id] !== h) { screens[u.id] = h; quiet[u.id] = Date.now(); }
    }
  } catch (e) { log(`fleet: ${e.message}`); }
}

// W-995 (Alex 12-09): the factory is the blocked-worker watcher; the old script, while it still runs, keeps the job alone.
const UNBLOCKER = Object.entries(config.roles || {}).find(([, r]) => r === 'agent-unblocker')?.[0] || 'agent-unblocker';
watches.blockedAlerts = afterRestart(watches.blockedAlerts || {});
async function blockedAlertTick() {
  if (await run('pgrep', ['-f', 'herdr-blocked-alert.py']).then(() => true, () => false)) { once('blocked alerts: ~/Code/scripts/herdr-blocked-alert.py still runs, so the factory leaves the unblocker to it'); return; }
  const agents = await listBlocked().catch(e => { once(`blocked alerts: ${e.message}`); return null; });
  if (!agents) return;
  watches.blockedAlerts = pruneBlocked(reconcileBlocked(watches.blockedAlerts || {}, agents, { unblocker: UNBLOCKER, now: now() }), Date.now());
  const ub = agents.find(a => a.label === UNBLOCKER), alert = nextAlert(watches.blockedAlerts, ub);
  if (!alert) return;
  const told = alert.ids.map(id => watches.blockedAlerts[id]), set = o => told.forEach(e => Object.assign(e, o));
  const ids = alert.ids.join(', '), labels = told.map(e => e.label).join(', ');
  if (DRY) { once(`dry run: would alert ${UNBLOCKER} to ${labels} (${ids})`); return; }
  set({ notification: 'submitting' });
  try { notifierSaved = saveNotifierCache(NOTIFIER_CACHE, { watches, woken }, notifierSaved); } catch (err) { once(`notifier cache: ${err.message}`); }
  try {
    await herdrRaw('agent', 'prompt', ub.ref, alert.text);
    set({ notification: 'notified', notifiedAt: now() }); log(`alerted ${UNBLOCKER}: ${labels} blocked (${ids})`);
  } catch (err) {
    if (err.herdrError?.code === 'agent_blocked') { set({ notification: 'pending' }); return; }
    // The prompt may have landed: never resend blind. The factory lead checks the unblocker's pane.
    const detail = err.message.slice(0, 300);
    set({ notification: 'uncertain', detail });
    apply([{ kind: 'message', payload: { to: LEAD, about: { blockedAlertUncertain: ids }, text: `[software factory] The blocked-worker alert for ${labels} (${ids}) may not have reached ${UNBLOCKER}: ${detail}. Read ${UNBLOCKER}'s pane; if it never saw the alert, any dialog still showing in ${labels} is waiting (W-995).` } }], 'factory');
  }
}

// A repo's local checkout with origin/main fetched (at most once a minute), for checks against main; null when none is here.
const fetchedAt = {};
async function mainGit(repo) {
  const dir = repo === 'built-rails' ? join(homedir(), 'Code/repos/built-rails-a') : Object.values(config.routing.supervisors).map(s => s.repos?.[repo]).find(Boolean)?.replace(/^~/, homedir());
  if (!dir) return null;
  const git = (...a) => run('git', ['-C', dir, ...a], { timeout: 60000, maxBuffer: 1 << 24 });
  if (Date.now() - (fetchedAt[dir] || 0) > 60000) { await git('fetch', '-q', 'origin', 'main').catch(() => {}); fetchedAt[dir] = Date.now(); }
  return git;
}

// W-574: the megamap viewer, optional; a missing install is an "unavailable" page, never a failed boot.
const megamap = config.megamap ? await retryingMount(config.megamap, { log }).catch(e => { log(`megamap: ${e.message}`); return null; }) : null;
if (megamap) log(`megamap: ${megamap.available ? `mounted at /megamap/ (${megamap.projects.map(p => p.id).join(', ')})` : `unavailable: ${megamap.missing.join('; ')}`}`);
http.createServer(createApi({ store, config, artifactRoot: ARTIFACTS, mounts: [megamap].filter(Boolean), gh: DRY ? null : liveGh, tw: DRY ? null : { createTask, getTask, findTask }, onMain: async (repo, m) => {
  // W-435: is this line of code in this file at this commit, and is that commit on origin/main?
  const git = await mainGit(repo);
  if (!git) return true; // ponytail: a repo with no checkout here can't be checked; the fields are still required
  if (!(await git('merge-base', '--is-ancestor', m.sha, 'origin/main').then(() => true, () => false))) return false;
  return (await git('show', `${m.sha}:${m.path}`).then(r => r.stdout, () => '')).includes(String(m.code).trim());
}, onMainFile: async (repo, path) => {
  // W-509: does this file exist on origin/main? An unknown repo counts as yes, so nothing is refused unchecked.
  const git = await mainGit(repo);
  return !git || git('cat-file', '-e', `origin/main:${path}`).then(() => true, () => false);
}, awsHost: DRY ? null : (await import('../hosts/sbx.mjs')).obsAccess(config.aws?.profile), readPr: async url => (await readPrs([url]))[0] || null,
  observed: () => ({ planning: () => ({ planning: projectsRead.planning || [], readAt: projectsRead.readAt }), specs: () => ({ ...specView(store.state, specRead()), readAt: projectsRead.readAt }), projects: () => ({ ...buildProjects({ ...projectsRead, works: store.state.work, prs: ownPrs, me: config.githubLogin, meName: config.teamworkName }), readAt: projectsRead.readAt, me: config.githubLogin }), units: fleet?.units || [], prs: openPrs, prChecks, prsReadAt, idleSince: watches.idleQueues || {}, graceMs: config.notify?.idleQueueGraceMs ?? 300000, queue: lastPlan, busy: lastBusy, drain, health, restartWaiting, usage, dispatchHealth: dispatchHealthView() }) }))
  .listen(PORT, '127.0.0.1', () => { log(`API and page on http://127.0.0.1:${PORT}`); apply(restartCommands(store.state, { lead: LEAD, bootAt: now() }), 'factory (restart)'); });

// The sandbox port (sbx workers on the board): MCP over HTTP only. The sandbox network policy allows this port and never
// PORT, so a sandbox can't reach the seat-trusting API; here the seat comes only from the sandbox's factory-minted token.
const SANDBOX_PORT = Number(process.env.FACTORY_SANDBOX_PORT || config.sandboxPort || 4849);
const SECRET_FILE = join(dirname(DB), 'sandbox-secret');
if (!existsSync(SECRET_FILE)) writeFileSync(SECRET_FILE, randomBytes(32).toString('hex'), { mode: 0o600 });
const SANDBOX_SECRET = readFileSync(SECRET_FILE, 'utf8').trim();
const workersOf = () => { try { return JSON.parse(readFileSync(join(dirname(DB), 'sandboxes.json'), 'utf8')); } catch { return {}; } };
const local = (seat, path, init = {}) => fetch(`http://127.0.0.1:${PORT}${path}`, { ...init, headers: { ...init.headers, 'x-seat': seat, 'x-factory': '1' } }).then(r => r.json());
const mcpApi = { get: (path, seat) => local(seat, path), post: (action, args, seat) => local(seat, '/api/actions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, args }) }) };
http.createServer(async (req, res) => {
  // No OAuth here: a 404 on discovery (/.well-known/...) tells an MCP client the server needs none.
  if (req.method !== 'POST' || !req.url.startsWith('/mcp')) { res.writeHead(req.url.startsWith('/mcp') ? 405 : 404).end(); return; }
  let body = ''; for await (const c of req) body += c;
  const verified = sandboxSeat(req.headers, SANDBOX_SECRET, workersOf()), seat = verified || `unverified sandbox ${req.headers['x-sandbox'] || '?'}`;
  try {
    const msg = JSON.parse(body);
    if (verified && [msg].flat().some(m => m?.method === 'initialize')) mcpInits[req.headers['x-sandbox']] = Date.now();
    const out = await createMcp({ config, seatOf: async () => seat, api: mcpApi })(msg);
    if (out == null) { res.writeHead(202).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  } catch (e) { res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: e.message } })); }
}).listen(SANDBOX_PORT, '127.0.0.1', () => log(`sandbox MCP on http://127.0.0.1:${SANDBOX_PORT}/mcp`));

// Read each worker's disk, drain full ones, and cycle a drained worker once it is between tasks.
// W-471: New-PR records are re-checked for another author's PR on the same files until they are dispatched.
async function duplicateTick() {
  if (DRY) return;
  const repos = [...new Set(unbuiltProposals(store.state).map(repoOf))];
  if (!repos.length) return;
  apply(duplicateCommands(store.state, await readOpenPrFiles(repos, config.githubOwner), { me: config.githubLogin }), 'factory (duplicate check)');
}

// Evolution phase 1 step 2: each review's linked report is copied into data/artifacts by its hash.
async function artifactTick(only) {
  if (DRY) return;
  await retainArtifacts(store, { root: ARTIFACTS, now, only,
    readHost: p => { const abs = p.replace(/^~\//, `${homedir()}/`); if (!abs.startsWith(CODE) || abs.includes('/../')) throw new Error(`${p} is outside ~/Code`); return readFile(abs); },
    readSandbox: (stream, rel) => { const sb = fleet?.units.find(u => u.supervisor?.label === stream)?.worker?.sandbox; if (!sb) throw new Error(`no sandbox found for ${stream}`); return readReport(sb, rel); } });
}

// What each started run ran with: harness, config, factory version and the instruction files, kept by hash.
const FACTORY_VERSION = await run('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD']).then(r => r.stdout.trim(), () => null);
// W-785: a park waiting only on a restart clears once this server has what it waited for; the factory developer verifies and resolves.
const BOOT_AT = new Date().toISOString();
restartBooted();
async function staleParkTick() {
  if (DRY || !FACTORY_VERSION) return;
  const git = (...a) => run('git', ['-C', ROOT, ...a]).then(() => true, () => false), shas = new Set();
  for (const w of Object.values(store.state.work)) if (w.waitingOn?.who) for (const m of `${w.waitingOn.who} ${w.waitingOn.what || ''}`.matchAll(/\b[0-9a-f]{7,40}\b/g)) shas.add(m[0]);
  const known = new Set(), live = new Set();
  for (const sha of shas) if (await git('cat-file', '-e', `${sha}^{commit}`)) { known.add(sha); if (await git('merge-base', '--is-ancestor', sha, FACTORY_VERSION)) live.add(sha); }
  const dev = Object.entries(config.roles || {}).find(([, r]) => r === DEVELOPER_ROLE)?.[0];
  for (const p of staleRestartParks(store.state.work, { boot: BOOT_AT, known: x => known.has(x), live: x => live.has(x) }))
    apply([{ kind: 'event', target: p.id, payload: { type: 'wait', clear: true, evidence: `The running factory (${FACTORY_VERSION}, up since ${BOOT_AT}) has what "${p.who}" waited for${p.shas.length ? ` (${p.shas.join(', ')})` : ''}.` } },
      ...(dev ? [{ kind: 'message', payload: { to: dev, work: p.id, about: { staleRestartPark: `${p.id}/${FACTORY_VERSION}` }, text: `[software factory, automated, not Alex] ${p.id}: its restart park cleared (live in ${FACTORY_VERSION}). Verify it live and resolve it, or say what's still missing.` } }] : [])], 'factory (restart park)');
}
const INSTRUCTIONS = { 'stream-supervisor role': '~/Code/.claude/agents/stream-supervisor.md', 'definition of done': '~/Code/plans/standards/DEFINITION_OF_DONE.md',
  'internal review (claude)': '~/.claude/skills/internal-review/SKILL.md', 'internal review (codex)': '~/Code/plans/standards/internal-review-codex.md' };
async function manifestTick() {
  if (DRY) return;
  // A run pins the spec as it is when it starts, not the last 30-minute read: the worker reads main live (phase 2).
  if (manifestsDue(store.state).length) try { projectsRead = { ...projectsRead, planning: inferRoots(await readPlanning(undefined, undefined, planBranches(store.state.work)), store.state.work), readAt: now() }; } catch (e) { once(`planning read for a pin: ${e.message}`); }
  await captureManifests(store, { root: ARTIFACTS, now, home: homedir(), factoryVersion: FACTORY_VERSION, config: readFileSync(join(ROOT, 'config.json'), 'utf8'),
    instructions: Object.fromEntries(Object.entries(INSTRUCTIONS).map(([k, p]) => [k, p.replace(/^~/, homedir())])), read: p => readFile(p),
    harness: stream => { const w = fleet?.units.find(u => u.supervisor?.label === stream)?.worker; return { agent: config.routing.supervisors[stream]?.agent || (w || config.routing.supervisors[stream] ? 'claude' : null), sandbox: w?.sandbox || null, model: tuned[stream]?.model ?? null, effort: tuned[stream]?.effort ?? null }; },
    spec: w => resolveSpec(w, specRead()) });
}

// A verified backup of the log and artifacts, one folder per day; config.backup sets folder, interval, days kept, or off.
const BACKUP = backupPlan(config);
async function backupTick() {
  if (DRY) return;
  const { root, keep } = BACKUP, day = now().slice(0, 10);
  const r = await verifyApart(backup({ db: DB, root: ARTIFACTS, to: join(root, day) }));
  log(`backup ${day}: ${r.events} events, ${r.artifacts} artifacts${r.problems.length ? `, PROBLEMS: ${r.problems.join('; ')}` : ', verified'}`);
  for (const d of readdirSync(root).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(0, -keep)) rmSync(join(root, d), { recursive: true, force: true });
}

async function restartTunedWorker(to, worker, want) {
  retuning.set(to, `${worker.label} is retuning`);
  try {
    delete tuned[to];
    writeFileSync(TUNED, JSON.stringify(tuned, null, 2));
    const canRestart = () => !store.state.quotaPark && !startedOn(store.state.work, [to, worker.label]);
    const result = await host.restart(worker, want, canRestart).catch(e => ({ ok: false, detail: e.message }));
    if (result.ok) { tuned[to] = { ...want, observed: result.actual || null }; writeFileSync(TUNED, JSON.stringify(tuned, null, 2)); }
    return result;
  } finally { retuning.delete(to); }
}

async function recycleTick() {
  if (!host || !fleet) return;
  for (const u of fleet.units.filter(u => supervisors.includes(u.supervisor?.label) && (u.worker?.sandbox || RC.host !== 'sbx'))) {
    try { const was = health[u.id]; health[u.id] = await host.health(u.worker); delete failing[u.id]; if (health[u.id].agentSince === null && was?.agentSince === null) goneTwice.add(u.id); else goneTwice.delete(u.id); if (health[u.id].agentSince && reviving[u.worker.label]) { delete reviving[u.worker.label]; saveReviving(); } } catch (e) { once(`health ${u.worker?.label}: ${e.message}`); failing[u.id] ??= { since: Date.now(), detail: execDetail(e.message) }; }
    const note = diskNote(u.worker.label, diskLogged[u.id], health[u.id]?.diskPct, [RC.threshold, RC.hardStop]);
    if (note) { log(note); diskLogged[u.id] = health[u.id].diskPct; }
  }
  // A guest that stops answering is reported once per episode, and its stream takes no new work (W-703).
  for (const h of hungWorkers(failing, Date.now())) {
    const u = fleet.units.find(x => x.id === h.unit), key = `${u?.worker?.label}/${h.since}`;
    if (!u?.worker || Object.values(store.state.messages).some(m => m.about?.guestHung === key)) continue;
    const text = `[software factory] ${u.worker.label}'s sandbox ${u.worker.sandbox} hasn't answered a health check for ${h.mins} min (sbx exec: "${h.detail}"): its guest is hung, whatever its pane shows. The factory sends ${u.supervisor.label} no new work until it answers.`;
    apply([{ kind: 'message', payload: { to: LEAD, about: { guestHung: key }, text: `${text} Fix: \`sbx stop ${u.worker.sandbox}\`, then \`node ~/Code/repos/software-factory/bin/factory.mjs up\` (reuses the sandbox; its work is kept).` } },
      { kind: 'message', payload: { to: u.supervisor.label, about: { guestHung: key, fyi: true }, text: `${text} The factory lead restarts it. Park a running job on it (progress --stage blocked --waitingOn "hung sandbox" --actor other) and resume after the restart.` } }], 'factory');
  }
  // When each worker's agent session started, read inside its sandbox with the disk check.
  const sessions = Object.fromEntries(Object.entries(health).filter(([, h]) => h?.agentSince).map(([k, h]) => [k, h.agentSince]));
  const toolless = toollessWorkers({ units: fleet.units.filter(u => supervisors.includes(u.supervisor?.label)), health, inits: mcpInits, since: Date.parse(BOOT_AT), now: Date.now() });
  for (const t of toolless) {
    const u = fleet.units.find(x => x.id === t.unit), about = { toolless: u.worker.label, session: t.session, fyi: true };
    // The session minute wobbles by one between readings.
    if (Object.values(store.state.messages).some(m => m.about?.toolless === about.toolless && Math.abs(m.about.session - t.session) <= 2)) continue;
    const text = `[software factory] ${u.worker.label}'s agent session started ${new Date(t.session * 60000).toISOString()} and never connected to the factory's MCP server, so it has no factory tools (inbox, read, progress). The factory restarts it at the next gap between jobs.`;
    apply([{ kind: 'message', payload: { to: u.supervisor.label, about, text: `${text} Until then, relay its reports on the record yourself.` } },
      { kind: 'message', payload: { to: LEAD, about, text } }], 'factory');
  }
  const plan = planRecycles({ units: fleet.units, health, works: store.state.work, threshold: RC.threshold, hardStop: RC.hardStop, recycling, supervisors, sessions, restartStale: !!RC.restartStale, hold: RC.hold || {}, goneTwice, failover: !!store.state.failover, quotaHeld: !!store.state.quotaPark, toolless: new Set(toolless.map(t => t.unit)), blocked: recycleBlocked });
  drain = plan.drain; hardStops = plan.stop; drainRead = true;
  for (const u of fleet.units) if (reviving[u.worker?.label]?.gaveUp && supervisors.includes(u.supervisor?.label)) drain.set(u.supervisor.label, `${u.worker.label} is down: ${reviving[u.worker.label].gaveUp}`);
  // A record's model or effort: restart its stream's free worker with them, then the next dispatch tick sends it.
  for (const [to, p] of retune) {
    const u = fleet.units.find(x => x.supervisor?.label === to);
    if (!u?.worker || !['idle', 'done'].includes(u.worker.status) || plan.due.some(d => d.unit === u.id)) continue;
    retune.delete(to);
    const job = startedOn(store.state.work, [to, u.worker.label]);
    if (job) {
      if (!Object.values(store.state.messages).some(m => m.about?.retuneSkipped === `${to}/${p.id}/${job}`)) apply([{ kind: 'message', payload: { to: LEAD, work: p.id, about: { retuneSkipped: `${to}/${p.id}/${job}` }, text: `[software factory] ${p.id} waits to restart ${u.worker.label} with model ${p.want.model || 'default'}, effort ${p.want.effort || 'default'}: ${job} is still started there while ${to} shows as free (W-987). Check ${job}: record what its worker reported, or park it.` } }], 'factory');
      continue;
    }
    if (DRY) { once(`dry run: would restart ${u.worker.label} with ${JSON.stringify(p.want)}`); continue; }
    const r = await restartTunedWorker(to, u.worker, p.want);
    log(`retune ${u.worker.label} for ${p.id}: ${r.ok ? 'done' : 'FAILED'}: ${r.detail}`);
    if (r.ok) {
      delete health[u.id];
      if (p.reviewReady && r.actual) apply([{ kind: 'message', payload: { to, work: p.id, about: { reviewTuned: `${p.id}/${p.reviewReady}/${now()}` },
        text: `[software factory] ${p.id} ${p.reviewReady} can start if it is still current. The replacement worker's live footer was verified at ${r.actual.model} ${r.actual.effort}. Check the parked review's handoff and checkout before briefing it.` } }], 'factory');
    }
    else if (!Object.values(store.state.messages).some(m => m.about?.retuneFailed === `${to}/${p.id}`)) apply([{ kind: 'message', payload: { to: LEAD, work: p.id, about: { retuneFailed: `${to}/${p.id}` }, text: `[software factory] Restarting ${u.worker.label} with model ${p.want.model || 'default'}, effort ${p.want.effort || 'default'} for ${p.id} failed: ${r.detail}. ${p.id} waits; file a factory record if it repeats.` } }], 'factory');
  }
  for (const d of plan.due) {
    const tell = (to, about, text) => apply([{ kind: 'message', payload: { to, about, text: `[software factory] ${text}` } }], 'factory');
    // A fresh sandbox runs its template's model until retuned, so the next dispatch retunes it (W-1232).
    const replaced = (dropped = '') => { drain.delete(d.to); delete recycling[d.unit]; delete health[d.unit]; delete tuned[d.to]; writeFileSync(TUNED, JSON.stringify(tuned, null, 2)); tell(d.to, { recycled: `${d.worker.sandbox}/${now()}` }, `${d.worker.label} was recycled (fresh sandbox, clean disk). It has none of its earlier context; brief it cold. If its pane shows Claude's bypass-permissions prompt, that one is Alex's to accept: ask local-head to tell him.${dropped ? ` Discarded with the old sandbox (replaced or stale): ${dropped}.` : ''}`); };
    if (d.restart) {
      const tries = d.dead && reviving[d.worker.label];
      if (tries?.gaveUp) continue;
      if (DRY) { once(`dry run: would restart ${d.worker.label}`); continue; }
      // A failed restart waits 10 min before the next try, so a broken agent start doesn't loop (11-11, stream-2).
      if (Date.now() - (restartFailedAt[d.unit] || 0) < 600000) continue;
      if (tries?.fails >= RESTART_TRIES) {
        drain.set(d.to, `repairing ${d.worker.label}'s sandbox`);
        log(`revive ${d.worker.label}: ${tries.fails} restarts failed; trying its sandbox`);
        const keep = since => {
          const jobs = openJobsSince(store.state.work, d.to, since);
          return RC.hold?.[d.to] || (jobs.length ? `it may hold unpushed work from ${jobs.join(', ')}` : unretainedStreams(store.state).has(d.to) ? 'it still holds a review report' : null);
        };
        const result = await reviveWorker(d.worker, { host, keep, log });
        log(`revive ${d.worker.label}: ${result.ok ? result.how : 'GAVE UP'}: ${result.detail}`);
        if (result.how === 'replaced') replaced();
        else if (result.ok) { drain.delete(d.to); delete health[d.unit]; tell(d.to, { restarted: `${d.worker.label}/${now()}`, fyi: true }, `${d.worker.label}'s sandbox had stopped; it is running again with a fresh session (repo and disk kept, context gone). Brief it cold.`); }
        else { reviving[d.worker.label] = { ...tries, gaveUp: result.detail }; saveReviving(); apply(reviveNotices({ worker: d.worker, stream: d.to, lead: LEAD, result, at: now() }), 'factory'); }
        continue;
      }
      const reviews = (d.resume || []).filter(ref => {
        const [work, round] = ref.split(' ');
        return store.state.work[work]?.assignments?.some(a => a.id === round && a.kind === 'review');
      });
      const want = reviews.length && isCodex(config.routing.supervisors, d.to) && codexReviewTuning(config, store.state.work[reviews[0].split(' ')[0]]);
      // A toolless session may sit in a sandbox that never got its baseline (W-1492): a restart alone can't fix that.
      if (d.toolless && host.restoreBaseline) log(`restart ${d.worker.label}: ${await host.restoreBaseline(d.worker.sandbox, d.worker.agent).then(() => 'baseline restored', e => `baseline NOT restored: ${e.message}`)}`);
      const r = want ? await restartTunedWorker(d.to, d.worker, want) : await host.restart(d.worker).catch(e => ({ ok: false, detail: e.message }));
      log(`restart ${d.worker.label}: ${r.ok ? 'done' : 'FAILED'}: ${r.detail}`);
      if (r.ok) {
        delete health[d.unit];
        const resume = (d.resume || []).filter(ref => !reviews.includes(ref));
        tell(d.to, { restarted: `${d.worker.label}/${now()}`, fyi: true, ...(reviews.length && { reviewResumes: reviews }) }, `${d.worker.label} was restarted between jobs (a fresh session in the same sandbox: repo and disk kept, context gone). Brief it cold.${resume.length ? ` Resume ${resume.join(', ')}: parked waiting on this fresh session.` : ''}${reviews.length ? ' Wait for the factory Resume notice for each parked review.' : ''} If its pane parks on a startup dialog, send it to local-head.`);
      }
      else if (d.dead) {
        restartFailedAt[d.unit] = Date.now();
        const fails = (reviving[d.worker.label]?.fails || 0) + 1;
        reviving[d.worker.label] = { fails, detail: r.detail }; saveReviving();
        if (fails === 1) tell(LEAD, { restartFailed: `${d.worker.label}/${now()}` }, `${d.worker.label} has no agent, and restarting it failed: ${r.detail}. The factory tries ${RESTART_TRIES} times, then its sandbox, and tells you if that fails too. Nothing to file.`);
      }
      else restartFailedAt[d.unit] = Date.now(), tell(LEAD, { restartFailed: `${d.worker.label}/${now()}` }, `Restarting ${d.worker.label} between jobs failed: ${r.detail}. File it as a factory record if it repeats.`);
      continue;
    }
    // Its reviews' reports are copied out first; a sandbox that still holds one isn't removed.
    await artifactTick(w => w.stream === d.to);
    if (unretainedStreams(store.state).has(d.to)) { once(`recycle ${d.worker.label}: waiting to copy its review reports`); continue; }
    const checked = releaseFinished(await host.preflight(d.worker), store.state.work);
    const found = host.salvage && !DRY && checked.some(p => p.blocking && !p.unknown) ? await host.salvage(d.worker, checked) : checked;
    const saved = found.filter(p => p.saved);
    if (saved.length) for (const to of [d.to, LEAD]) tell(to, { salvaged: `${d.worker.sandbox}/${now()}` }, `${d.worker.label} is due a recycle (${d.why}). Before it, the factory saved work only its sandbox held: ${saved.map(p => p.problem).join('; ')}. Apply a patch with \`git apply\` (uncommitted) or \`git am\` (commits) in a fresh worktree when that job resumes.`);
    const problems = found.filter(p => p.blocking), dropped = found.filter(p => !p.blocking).map(p => `${p.path}: ${p.problem}`).join('; ');
    const unknown = problems.find(p => p.unknown);
    if (unknown) { once(`recycle ${d.worker.label}: ${unknown.problem}; retrying at the next health check`); continue; }
    if (problems.length) {
      recycleBlocked.add(d.to);
      const key = blockKey(d.worker.sandbox, problems), list = problems.map(p => `${p.path}: ${p.problem}`).join('; ');
      if (!Object.values(store.state.messages).some(m => m.about?.recycleBlocked === key))
        for (const to of [d.to, LEAD]) tell(to, { recycleBlocked: key }, `${d.worker.label} is due a recycle (${d.why}), but this work would be lost with it: ${list}. Push or discard it; the factory retries between jobs. Until then the stream keeps taking work, up to ${Math.round(RC.hardStop * 100)}% disk.`);
      continue;
    }
    recycleBlocked.delete(d.to);
    if (DRY) { once(`dry run: would recycle ${d.worker.label} (${d.worker.sandbox})`); continue; }
    recycling[d.unit] = { step: 'replacing the sandbox' };
    drain.set(d.to, `recycling ${d.worker.label}`);
    log(`recycle ${d.worker.label}: starting (${d.why})`);
    const r = await host.recycle(d.worker, log).catch(e => ({ ok: false, detail: e.message }));
    log(`recycle ${d.worker.label}: ${r.ok ? 'done' : 'FAILED'}: ${r.detail}`);
    if (r.ok) replaced(dropped);
    else { recycling[d.unit] = { step: 'failed', failed: r.detail }; tell(LEAD, { recycleFailed: `${d.worker.sandbox}/${now()}` }, `Recycling ${d.worker.label} failed: ${r.detail}. Its stream takes no new work until this is fixed; file it as a factory record.`); }
  }
}

// Long-lived seats restart fresh once a day at a quiet hour (Alex, 11-09); each starts cold from its handoff file.
// ponytail: the once-a-day mark is in memory, so a live restart inside the hour may restart an idle seat twice.
// Persisted, so a server restart inside the quiet hour can't restart a seat twice the same day.
const RESTARTED = join(dirname(DB), 'seat-restarts.json');
const restartedOn = (() => { try { return JSON.parse(readFileSync(RESTARTED, 'utf8')); } catch { return {}; } })();
// The board tools each seat was last started with (W-431): a changed role restarts the seat at its next gap.
const SEAT_TOOLS = join(dirname(DB), 'seat-tools.json');
const toolsDone = (() => { try { return JSON.parse(readFileSync(SEAT_TOOLS, 'utf8')); } catch { return {}; } })();
const toolsOf = seat => toolsFor(roleOf(config, seat.label)).map(t => t.name).sort().join(',');
const seatFailedAt = {}, contextDone = {};
// W-1232 (Alex 12-14): a seat whose last turn ended on its provider's usage-limit stop fails that provider over to the other; both stopped parks dispatch.
let usage = null;
const CLAUDE_USAGE = join(dirname(DB), 'usage-claude.json');
function quotaFailover(agents) {
  if (!featureOn(store.state, config, 'claudeFailover')) return;
  const d = quotaDecision({ failover: store.state.failover, quotaPark: store.state.quotaPark, usage, ...readQuotaEvidence(agents) });
  if (!d) return;
  const tell = text => ['local-head', 'factory-developer'].map(to => ({ kind: 'message', payload: { to, about: { quota: d.why.slice(0, 120) }, text: `[software factory, automated, not Alex] ${text}` } }));
  const resets = Object.entries(usage || {}).map(([p, u]) => u.limits.map(l => `${p} ${l.limit} ${l.windows.map(w => `${w.usedPercent}% of ${w.windowMinutes}m, resets ${w.resetsAt}`).join(', ')} (${l.ageMin}m old)`).join('; ') || `${p} unknown`).join('; ');
  if (d.park) {
    log(`quota park: ${d.why}`);
    return apply([{ kind: 'quota_park', payload: { on: true, why: d.why } }, ...tell(`The factory holds dispatch on every stream (${d.why}). Usage: ${resets}. Clear the hold on the dashboard once a provider's recovery is verified.`)], 'factory (quota)');
  }
  const to = d.from === 'claude' ? 'Codex' : 'Claude', from = d.from === 'claude' ? 'Claude' : 'Codex';
  log(`failover: ${from} quota stop (${d.why}); every ${from} seat, stream and review moves to ${to}`);
  apply([{ kind: 'failover', payload: { on: true, from: d.from, why: d.why } }, ...tell(`${from} hit its usage limit (${d.why}). The factory failed every ${from} seat, stream, internal review and host launch over to ${to}; seats switch at their next safe gap. Seats marked stays and sandboxes with unpushed work switch by hand. Usage: ${resets}. You can also switch back on the dashboard once ${from}'s recovery is verified.`)], 'factory (quota)');
  refreshConfigAgents();
}

async function seatRestartTick() {
  if (!fleet || !config.seatRecycle?.enabled) return;
  const agents = [...fleet.others, ...fleet.units.flatMap(u => [u.supervisor, u.worker].filter(Boolean))];
  usage = readQuotaUsage(agents, { claudeFile: CLAUDE_USAGE });
  const hostSeats = new Set(seatsOf(config).filter(s => ['claude', 'codex'].includes(s.kind)).map(s => s.label));
  quotaFailover(agents.filter(a => hostSeats.has(a.label)));
  const seats = seatsOf(config);
  const context = await readSeatContext(seats, agents, config.seatRecycle, async pane => (await herdrRaw('pane', 'process-info', '--pane', pane)).process_info.foreground_processes);
  apply(contextNotices(context, config.seatRecycle.noticeTokens, store.state.messages), 'factory (context notice)');
  const launched = {};
  for (const seat of seats.filter(s => s.kind === 'claude' && !s.stays && !s.resume)) { const a = agents.find(x => x.label === seat.label && x.agent === 'claude'); if (a?.ref) launched[seat.label] = await argvOf(herdrRaw, a.ref).catch(() => null); }
  for (const { seat, pane, startOnly } of planSeatRestarts(seats, agents, store.state, { now: now(), ...config.seatRecycle, done: restartedOn, toolsOf, toolsDone, failedAt: seatFailedAt, context, contextDone, launched, failover: !!store.state.failover, quotaHeld: !!store.state.quotaPark })) {
    const a = agents.find(x => x.label === seat.label);
    const ctx = context[seat.label], over = ctx && config.seatRecycle?.contextTokens?.[seat.role] <= ctx.tokens && contextDone[seat.label]?.sid !== ctx.sid;
    const why = startOnly ? 'its last restart left it at the shell' : over ? `its context reached ${Math.round(ctx.tokens / 1000)}k` : a?.agent && a.agent !== seat.kind ? `switching from ${a.agent} to ${seat.kind}` : toolsDone[seat.label] !== toolsOf(seat) ? 'its factory tools changed' : staleLaunch(seat, launched[seat.label]) ? 'its launch line changed' : 'daily fresh start';
    if (DRY) { once(`dry run: would restart ${seat.label}`); continue; }
    const stopped = startOnly || await stopSeat(seat, pane, herdrRaw).catch(e => { log(`seat restart ${seat.label}: ${e.message}`); return false; });
    const started = stopped && await startSeat(seat, pane, herdrRaw).then(() => seatUp(seat, pane, herdrRaw), e => { log(`seat restart ${seat.label}: start failed: ${e.message}`); return false; });
    // Recorded done only once the fresh agent is verified up; a failure retries after seatFailedAt's rest (W-879).
    if (started) { restartedOn[seat.label] = now().slice(0, 10); toolsDone[seat.label] = toolsOf(seat); delete seatFailedAt[seat.label]; if (over) contextDone[seat.label] = { sid: ctx.sid, at: now() }; writeFileSync(RESTARTED, JSON.stringify(restartedOn)); writeFileSync(SEAT_TOOLS, JSON.stringify(toolsDone)); }
    else seatFailedAt[seat.label] = { at: now(), pane: stopped ? pane : null };
    log(`seat restart ${seat.label} (${why}): ${started ? 'fresh session, verified up' : stopped ? 'at its shell, NOT STARTED: started again in 30 min, or run factory.mjs up' : 'did not exit; left running; retried in 30 min'}`);
    // W-791: a fresh supervisor forgets what its last session acked; tell it what's still its to start.
    const open = started && supervisors.includes(seat.label) ? openRounds(store.state.work, seat.label) : [];
    if (open.length) apply([{ kind: 'message', payload: { to: seat.label, about: { freshRounds: `${seat.label}/${now()}` }, text: `[software factory] You restarted fresh (${why}). These rounds on your stream wait on you: ${open.join("; ")}. Read each record, ack what is unacked, resume a round already started from its handoff, and start the rest in queue order. Before briefing a Codex review, verify the worker model and effort. If they do not match, wait for the factory retune.` } }], 'factory');
  }
}

// A tick still running skips the next; one slower than a minute is logged so a stalled loop names itself.
// Alex 12-08: a queued restart runs at the factory's next quiet moment; agents queue it, the factory carries it out.
let restartWaiting = [];
function restartBooted() {
  const seats = [...supervisors, config.routing.questionsRouter, ...Object.keys(config.roles || {}), ...seatsOf(config).map(s => s.label)];
  apply(restartDoneCommands(store.state.restartRequest, { bootAt: BOOT_AT, version: FACTORY_VERSION, seats }), 'factory (restart)');
}
async function restartQueueTick() {
  const request = store.state.restartRequest;
  if (!request || !fleet || DRY) { restartWaiting = []; return; }
  const gitClean = !(await run('git', ['-C', ROOT, 'status', '--porcelain']).then(r => r.stdout.trim(), () => 'unknown'));
  const agents = [...(fleet.others || []), ...fleet.units.flatMap(u => [u.supervisor, u.worker])].filter(Boolean);
  const head = await run('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD']).then(r => r.stdout.trim(), () => null);
  const gate = restartGate({ request, agents, works: store.state.work, supervisors, gitClean, nowMs: Date.now(), head, recycling });
  restartWaiting = gate.waiting;
  if (!gate.go) return;
  apply([{ kind: 'restart_start', payload: {} }], 'factory (restart)');
  log(`restart: quiet now, running bin/restart.mjs (queued ${request.at} by ${request.by.join(', ')})`);
  const child = spawn(process.execPath, [join(ROOT, 'bin/restart.mjs')], { cwd: ROOT, detached: true, stdio: 'ignore', env: { ...process.env, FACTORY_DB: DB, FACTORY_PORT: String(PORT) } });
  child.unref();
  // Still running here means the checks refused before anything stopped: say why once, and wait for a new commit.
  child.on('exit', code => {
    if (code === 0) return;
    const why = (readFileSync(join(dirname(DB), 'restart.log'), 'utf8').trim().split('\n').at(-1) || `exit ${code}`).replace(/^\S+ /, '');
    const dev = Object.entries(config.roles || {}).find(([, r]) => r === DEVELOPER_ROLE)?.[0];
    apply([{ kind: 'restart_failed', payload: { head, why } }, ...(dev ? [{ kind: 'message', payload: { to: dev, about: { restartFailed: `${head}/${now()}` }, text: `[software factory, automated, not Alex] The queued restart did not run: ${why}. The factory is still on ${FACTORY_VERSION}; it retries after the next commit.` } }] : [])], 'factory (restart)');
  });
}

// W-892 (Alex): skills sync on a schedule, not only at factory.mjs up. The server runs outside the sandbox, so links land;
// a failure goes to the factory lead once per distinct error a day and never blocks a seat. Standards mirror every inbox tick.
async function skillSyncTick() {
  if (DRY) return;
  for (const script of ['sync-peer-skills.sh', 'sync-codex-skills.sh']) {
    // A script that warns on stderr and exits 0 (a link the OS refused) counts as failed too.
    const problem = await run('bash', [join(homedir(), 'Code/.claude', script)], { timeout: 120000 }).then(r => r.stderr.trim() || null, e => e.stderr || e.message);
    if (!problem) continue;
    log(`skill sync ${script}: ${String(problem).split('\n').find(Boolean)}`);
    const notice = skillSyncNotice(store.state.messages, script, problem, now().slice(0, 10), LEAD);
    if (notice) apply([notice], 'factory');
  }
}
const every = (ms, fn) => { let running = false; const run = async () => { if (running) return; running = true; const t0 = Date.now(); let err; try { await fn(); } catch (e) { err = e; log(e.message); } finally { running = false; runtime.tick(fn.name || 'tick', Date.now() - t0, err); if (Date.now() - t0 > 60000) log(`slow tick: ${fn.name || 'tick'} took ${Math.round((Date.now() - t0) / 1000)}s`); } }; run(); setInterval(run, ms); };
setInterval(runtime.flush, 3600000);
await fleetTick();
every(config.poll.fleetMs, fleetTick);
every(blockedPollMs(config), blockedAlertTick);
every(config.notify?.intervalMs ?? 15000, inboxTick);
every(config.notify?.intervalMs ?? 15000, readyTick);
every(config.notify?.intervalMs ?? 15000, questionHoldTick);
every(config.poll.githubMs, githubTick);
every(1800000, projectsTick);
every(3600000, skillSyncTick);
every(config.poll.githubMs, rerequestTick);
every(config.poll.teamworkMs, teamworkTick);
// W-685: the factory reads every open support record's whole Teamwork thread, so an intake never depends on what a seat can reach.
const THREADS = join(ROOT, 'data/support-threads');
async function supportThreadTick() {
  mkdirSync(THREADS, { recursive: true });
  for (const w of Object.values(store.state.work).filter(x => supportOf(store.state, x.id) && (!['done', 'cancelled'].includes(x.phase) || watched(x)) && taskOf(x))) {
    try {
      const thread = await taskThread(taskOf(w)), snap = threadSnapshot(w, thread);
      // Phase 5 (Alex 12-09): a watched merged support record is confirmed once its Teamwork task is complete.
      if (watched(w) && /^complete/i.test(thread.status || '')) { apply([{ kind: 'event', target: w.id, payload: { type: 'support_confirmed', via: 'teamwork', status: thread.status } }], 'teamwork'); continue; }
      if (snap.hash === w.supportThread?.hash) continue;
      const path = join(THREADS, `${w.id}.md`);
      writeFileSync(path, snap.text);
      // Kept as the record's artifact too, so a worker reads it through the factory, never through a credential (W-686).
      const bytes = Buffer.from(snap.text), art = looksSecret(bytes) ? null : { sha256: storeBytes(ARTIFACTS, bytes), bytes: bytes.length };
      const news = threadNews(w, thread, w.supportThread, { stream: routeOf(w, Object.keys(config.routing.supervisors || {})), lead: LEAD, two: twoGates(store.state) });
      if (news && !Object.values(store.state.messages).some(m => m.about?.supportNews === news.key)) apply([{ kind: 'message', payload: { to: news.to, work: w.id, about: { supportNews: news.key }, text: news.text } }], 'factory');
      apply([{ kind: 'event', target: w.id, payload: { type: 'support_thread', path, commentIds: snap.commentIds, total: snap.total, hash: snap.hash } },
        ...(art ? [{ kind: 'artifact', payload: { key: `${w.id}@thread:${snap.hash}`, work: w.id, head: null, link: path, from: 'host', status: 'retained', found: path, ...art } }] : [])], 'teamwork');
    } catch (e) { once(`support thread ${w.id}: ${e.message}`); }
  }
}
every(config.poll.supportThreadMs ?? 600000, supportThreadTick);
every(RC.healthMs, recycleTick);
every(60000, artifactTick);
every(60000, duplicateTick);
every(60000, manifestTick);
if (BACKUP) every(BACKUP.everyMs, backupTick); else log('backups are off (config.backup.enabled is false)');
every(60000, seatRestartTick);
every(30000, restartQueueTick);
every(3600000, staleParkTick);
// W-568: a heartbeat far past due means the Mac slept; its pooled connections are dead, so the server takes a fresh pool.
let beatAt = Date.now();
setInterval(() => {
  const n = Date.now(), gap = missedMs(beatAt, n, 30000); beatAt = n;
  if (gap) log(`the Mac was asleep about ${Math.round(gap / 60000)} min; ${freshPool() ? 'fresh network pool taken' : 'no network pool to refresh'} (W-568)`);
}, 30000);
// W-564: GitHub auto-merge for small, quick fixes: our PRs on main with no project or hold, ready after the internal review.
// GitHub's ruleset decides when they merge. Off in config until Alex's rule text lands; until then decisions log as "would".
const AM = { enabled: false, repos: ['built-rails'], ...config.autoMerge };
every(config.poll.githubMs, async function autoMergeTick() {
  if (DRY || !openPrs.size) return;
  const repoOf = u => String(u || '').match(/github\.com\/[\w.-]+\/([\w.-]+)\/pull\//)?.[1];
  const records = Object.values(store.state.work).filter(w => !['done', 'cancelled'].includes(w.phase) && AM.repos.includes(repoOf(w.links?.pr)));
  // A record's Teamwork task name, from the projects read, alongside its own title (W-737).
  const leaves = buildProjects({ ...projectsRead, works: store.state.work, prs: ownPrs, me: config.githubLogin, meName: config.teamworkName }).projects.flatMap(p => p.leaves);
  const names = w => [w.title, ...leaves.filter(l => l.work === w.id).map(l => l.name)];
  for (const x of labelPlan(records, openPrs, { me: config.githubLogin, names })) {
    try { await gh.addLabel(x.pr, DO_NOT_MERGE); apply([{ kind: 'event', target: x.work, payload: { type: 'note', text: `Labelled ${x.pr} "${DO_NOT_MERGE}": a flipper-flag removal (Alex, 12-02, W-737).` } }], 'factory (labels)'); log(`label ${x.work} ${x.pr}`); }
    catch (e) { once(`label ${x.work} ${x.pr} failed: ${e.message}`); }
  }
  for (const x of autoMergePlan(records, openPrs, { me: config.githubLogin, spec: w => resolveSpec(w, specRead()), names }).filter(x => x.action)) {
    if (!AM.enabled) { once(`auto-merge (off): would ${x.action} ${x.work} ${x.pr}: ${x.reason}`); continue; }
    try {
      await gh.autoMerge(x.pr, x.action === 'enable');
      const text = `GitHub auto-merge turned ${x.action === 'enable' ? 'on' : 'off'} for ${x.pr}: ${x.reason} (W-564).`;
      apply([{ kind: 'event', target: x.work, payload: { type: 'note', text } },
        { kind: 'message', payload: { to: 'local-head', work: x.work, about: { autoMerge: `${x.work}/${x.action}/${openPrs.get(x.pr)?.head}` }, text: `[software factory, automated, not Alex] ${x.work}: ${text} Put it in Alex's digest.` } }], 'factory (auto-merge)');
      log(`auto-merge ${x.action} ${x.work}: ${x.reason}`);
    } catch (e) { once(`auto-merge ${x.action} ${x.work} failed: ${e.message}`); }
  }
});
// W-561: each finished worker job's tokens, read in its sandbox before a recycle can take them; and which Claude sessions
// each supervisor seat has had, so the weekly report can total a seat's tokens.
const USAGE_FROM = '2026-11-18T19:50:00.000Z', SEAT_SESSIONS = join(dirname(DB), 'seat-sessions.json');
const seatSessions = (() => { try { return JSON.parse(readFileSync(SEAT_SESSIONS, 'utf8')); } catch { return {}; } })();
every(300000, async function usageTick() {
  if (DRY || !fleet) return;
  let grew = false;
  for (const u of fleet.units) { const s = u.supervisor; if (s?.session && supervisors.includes(s.label) && !seatSessions[s.label]?.[s.session]) { (seatSessions[s.label] ??= {})[s.session] = now(); grew = true; } }
  if (grew) writeFileSync(SEAT_SESSIONS, JSON.stringify(seatSessions, null, 2));
  const workers = fleet.units.filter(u => u.worker?.sandbox && supervisors.includes(u.supervisor?.label)).map(u => u.worker);
  for (const d of usageDue(store.state, { workers: workers.map(x => x.label), since: USAGE_FROM })) {
    const wk = workers.find(x => x.label === d.a.owner), kind = agentOf(config, wk.label) === 'codex' ? 'codex' : 'claude';
    try {
      const r = await readUsage(wk.sandbox, kind, d.windows);
      store.append({ kind: 'manifest', payload: { key: d.key, usage: r.byModel, cost: costOf(r.byModel, config.prices), agent: kind, windows: d.windows } }, by('factory (usage)'));
    } catch (e) { once(`usage ${d.key}: ${e.message}`); }
  }
});
/** Each supervisor seat's tokens over a report window, from its recorded Claude sessions. */
const supervisorUsage = async (since, until) => Promise.all(Object.entries(seatSessions).map(async ([label, ss]) => {
  const usage = await readHostUsage(Object.keys(ss), [[since, until]]).catch(() => ({}));
  return { label, sessions: Object.keys(ss).length, tokens: sumTokens(usage), cost: costOf(usage, config.prices) };
}));
// W-558: the weekly outcomes-by-agent report, Mondays from 10:00 UTC, over the 7 days before; local-head brings it to Alex.
every(3600000, async function outcomesTick() {
  const t = new Date(), day = now().slice(0, 10);
  if (DRY || t.getUTCDay() !== 1 || t.getUTCHours() < 10 || Object.values(store.state.messages).some(m => m.about?.outcomesReport === day)) return;
  const since = new Date(Date.parse(`${day}T00:00:00Z`) - 7 * 86400000).toISOString(), until = `${day}T00:00:00.000Z`;
  const cfg = { since, until, codexSince: codexSinceOf(config), supervisorUsage: await supervisorUsage(since, until) };
  const out = join(homedir(), 'Code/plans', `factory-outcomes-${day}.md`);
  writeFileSync(out, outcomesMarkdown(outcomes(store.state, cfg), cfg) + (scorecardEnabled(config) ? `\n${scorecardMarkdown(scorecard(store.state, cfg))}` : ''));
  apply([{ kind: 'message', payload: { to: 'local-head', about: { outcomesReport: day }, text: `[software factory, automated, not Alex] This week's outcomes by agent (Claude vs Codex, W-558): ${out}. Give Alex the headline numbers.` } }], 'factory (outcomes)');
});
// W-732: a pushed factory fix isn't live until the server restarts; say so instead of letting the record read done.
every(300000, async function serverBehindTick() {
  if (DRY || !FACTORY_VERSION) return;
  const out = await run('git', ['-C', ROOT, 'log', '--format=%h %ct %(trailers:key=Restart,valueonly,separator=%x2C)%x1f%s', `${FACTORY_VERSION}..HEAD`]).then(r => r.stdout.trim(), () => '');
  const commits = out ? out.split('\n').map(l => { const [head, subject] = l.split('\x1f'), [sha, ct, ...t] = head.split(' '); return { sha, at: Number(ct) * 1000, subject, urgent: /urgent/i.test(t.join(' ')) }; }) : [];
  const note = serverBehindNote({ boot: FACTORY_VERSION, commits, messages: store.state.messages, now: Date.now() });
  if (note) { const { restart, ...msg } = note; apply([{ kind: 'restart_request', payload: restart }, { kind: 'message', payload: msg }], 'factory (version)'); }
});
