// What each seat should find in its inbox: board requests, worker stops, idle queues and answers, as message commands.
// Pure. A message is created once per subject; waking the seat is the Wake port's job, not this one's.
import { isTrustedReviewSeat } from './capabilities.mjs';
import { alertedPanes } from './blocked-alert.mjs';
import { BUILDING, LIVE_ASSIGNMENT, TERMINAL, isFactoryWork, enteredAt } from './work.mjs';
import { supportOf } from './store.mjs';
import { wrongMode } from '../fleet/status.mjs';
import { HOTFIX_RULE } from './support.mjs';
import { eligibleRequests, planWorkerStops, planBlockedWorkers, planIdleQueues, planIdleOwners, finishedPanes, notifiedReviewHeads, routeOf, streamHold, workerJob, PREFIX } from './notifier.mjs';
import { toldRequests } from './dispatch.mjs';
import { dispatchCandidates, dispatchHealth, leadSlot } from './dispatch-health.mjs';
const LOCAL_HEAD_NOTES_FROM = '2026-11-11T19:00:00.000Z';

/**
 * Subjects already told: V2 messages, and imported V1 notifications (so cutover tells nobody twice).
 * @param v1Before only V1 notices sent before this time count; shadow mode passes its start so it decides independently.
 */
export function toldKeys(state, v1Before = null) {
  const told = new Set();
  for (const m of Object.values(state.messages)) for (const [k, v] of Object.entries(m.about || {})) if (k !== 'requests') for (const x of [v].flat()) told.add(`${k}:${x}`);
  for (const k of toldRequests(state.work, state.messages)) told.add(`requests:${k}`);
  for (const n of Object.values(state.notifications)) {
    if (n.status !== 'submitted' || v1Before && n.at >= v1Before) continue;
    for (const r of n.requests || []) told.add(`requests:${r}`);
    for (const a of n.answers || []) told.add(`answers:${a}`);
    if (n.workerStop) told.add(`workerStop:${n.workerStop}`);
    if (n.idleQueue) told.add(`idleQueue:${n.idleQueue}`);
  }
  return told;
}

// W-594: a restricted field reaching several shared surfaces gets its design settled before code, not across review rounds.
const DESIGN_NOTE = {
  dispatch: ' Design check (W-594): before any code, the worker writes a short design note and you file it with deliver (title starting "Design note"): each surface the restricted field reaches; where masking happens and the single place its read and write rule is decided; where ability checks run, per row or batched; what non-readers see. A design question that needs a product call is an ask now, before the build. Implementation done needs the note delivered.',
  review: ' Design check (W-594): the reviewer checks the PR against its design note (deliverables tool, this record) and flags every surface, mask or ability check that departs from it.',
};
const msg = (to, work, about, text) => ({ kind: 'message', payload: { to, work, about, text: `${PREFIX} ${text}` } });
const quote = t => `"${String(t).replace(/["\n]/g, "'").slice(0, 60)}"`;

/**
 * @param cfg {supervisors, seats: labels that exist, router, cutoff, answersSince, v1Before, workers: {worker label: its supervisor}}
 * @param fleet {units, now, watches: {workerStops, idleQueues}} or null when the fleet couldn't be read
 * @returns {{cmds, watches}}
 */
// file.rb:N refs in a record's text, as [basename, line].
const refs = w => [...`${w.title} ${w.objective || ''}`.matchAll(/([\w.-]+\.[a-z]{1,4}):(\d+)/g)].map(m => [m[1], Number(m[2])]);
/** Open records citing the same file within 15 lines (W-269): a discovery the board likely already holds. */
function dupeNote(w, works) {
  const mine = refs(w), hits = [];
  if (!mine.length || isFactoryWork(w)) return '';
  for (const o of Object.values(works)) {
    if (o.id === w.id || isFactoryWork(o) || ['done', 'cancelled'].includes(o.phase)) continue;
    const hit = refs(o).find(([f, n]) => mine.some(([g, m]) => f === g && Math.abs(n - m) <= 15));
    if (hit) hits.push(`${o.id} (${hit[0]}:${hit[1]})`);
  }
  return hits.length ? ` Likely duplicate of ${hits.join(', ')}: check before triaging; if so, withdraw it with a note there.` : '';
}

const DOUBT = /meant otherwise|means? otherwise|say so\b|I read it as|\bif \(?[a-z]\)? meant\b/i;
const DOUBT_FROM = '2026-12-14T18:00:00Z';

// W-1602: a Codex supervisor read "model: opus" as a worker it must wait for.
export const TUNED_RULE = "A record's model and effort are the factory's: it tunes your worker before it sends you a round, and a Codex worker runs the effort and ignores the model. Start each round on your worker as it is; never wait for a retune.";
export function inboxCommands(state, cfg, fleet = null) {
  const told = toldKeys(state, cfg.v1Before), cmds = [];
  for (const e of eligibleRequests(state.work, cfg.cutoff, cfg.supervisors)) {
    // A round the dispatch plan holds in the factory queue (W-505) is told to a stream only once one is free for it.
    if (!e.to || told.has(`requests:${e.key}`) || cfg.heldRequests?.has(e.key)) continue;
    cmds.push(msg(e.to, e.work, { requests: e.key }, `${e.key} ${e.type}${e.synthetic ? ' [SYNTHETIC]' : ''} ${quote(e.title)}: read the record and handle it per your role; ack the request when you have.${state.work[e.work]?.model || state.work[e.work]?.effort ? ` ${TUNED_RULE}` : ''}${state.work[e.work]?.designCheck ? DESIGN_NOTE[e.type] || '' : ''}${e.type === 'dispatch' && supportOf(state, e.work) ? ` Support (W-797): ${HOTFIX_RULE}. Put that in the worker's brief.` : ''}${e.type === 'fixes' ? ' Same class (W-596): for each item the worker addresses, have it look through the PR for other problems of the same shape and fix them, or say why leaving them is the better call.' : ''}${cfg.hostHowTo?.[e.to] ? ` Host stream: spawn this job's worker per ${cfg.hostHowTo[e.to]}.` : ''}${cfg.projectNotes?.[e.work] ? ` ${cfg.projectNotes[e.work]}` : ''}`));
  }
  for (const [id, q] of Object.entries(state.questions)) {
    if (q.status !== 'answered' || !q.answer || q.answer.supersededBy || told.has(`answers:${id}`) || q.answer.sentTo || (cfg.answersSince && q.answer.at < cfg.answersSince)) continue;
    const rec = state.work[q.work];
    // The router's pick wins; else the asking seat if it still exists, else the record's stream, else the router.
    const to = q.answer.routeTo || [q.from].find(f => cfg.seats.includes(f)) || (rec && routeOf(rec, cfg.supervisors)) || cfg.router;
    // Support goes before any job not mid-flight, a resume included (Alex, 11-09).
    const support = cfg.supervisors.includes(to) ? Object.values(state.work).filter(o => o.id !== q.work && !TERMINAL.includes(o.phase) && routeOf(o, cfg.supervisors) === to && supportOf(state, o.id)
      && !(o.assignments || []).some(a => ['started', 'blocked'].includes(a.status))).flatMap(o => (o.assignments || []).filter(a => a.status === 'queued').map(a => `${o.id} ${a.id}`)) : [];
    const first = support.length && q.work ? ` Support first (Alex, 11-09): start ${support.join(', ')} before resuming ${q.work}; ${q.work} resumes after it.` : '';
    // W-1230: the chosen option's own words go with its letter; a bare "(a)" was read as a different option.
    const chosen = q.answer.choice && (q.options || []).find(o => o?.key === q.answer.choice)?.text;
    const text = `Answer to ${id}${q.from && q.from !== to ? ` (asked by ${q.from})` : ''}: ${[q.answer.choice && `(${q.answer.choice})${chosen ? ` "${chosen}"` : ''}`, q.answer.note].filter(Boolean).join(' ')}${first}`;
    cmds.push(msg(to, q.work || null, { answers: id }, text));
    // The record's own seat hears it too when someone else asked (W-243).
    const own = rec && [rec.stream, rec.owner].find(x => x && x !== to && cfg.seats.includes(x));
    if (own) cmds.push(msg(own, q.work, { answers: id }, text));
  }
  // W-1230: an ack that second-guesses the answer ("I read it as...", "if (a) meant otherwise, say so") closes nothing silently.
  for (const [id, q] of Object.entries(state.questions)) {
    const ack = q.answer?.ack;
    if (!ack?.note || ack.at < DOUBT_FROM || !DOUBT.test(ack.note) || told.has(`answerDoubt:${id}`)) continue;
    cmds.push(msg('local-head', q.work || null, { answerDoubt: id }, `${ack.by} acked ${id} unsure of the answer: "${String(ack.note).slice(0, 300)}". Alex chose (${q.answer.choice || '-'})${(q.options || []).find(o => o?.key === q.answer.choice) ? ` "${q.options.find(o => o.key === q.answer.choice).text}"` : ''}. Check it was applied as meant and tell ${ack.by} if not.`));
  }
  // W-595: a reviewer's blocker that joined a running round: its supervisor hears once, to fold it in now.
  for (const w of Object.values(state.work)) for (const f of (w.findings || []).filter(f => f.status === 'open' && f.source?.joins)) {
    const a = (w.assignments || []).find(x => x.id === f.source.joins), to = routeOf(w, cfg.supervisors), key = `${w.id}/${f.id}`;
    if (!to || !a || !LIVE_ASSIGNMENT.includes(a.status) || told.has(`blocker:${key}`)) continue;
    cmds.push(msg(to, w.id, { blocker: key }, `${w.id} ${a.id}: a reviewer's blocker ${f.id} arrived while ${a.id} runs: ${String(f.text).slice(0, 300)} Brief your worker to fold it into ${a.id} now. Its report answers ${f.id}, fixed or not, with the commit; settle ${f.id} (settle_finding) before recording ${a.id} done, since the factory refuses done while it's open.`));
  }
  // The deliverable inbox (Alex 11-18): local-head hears of each new item once, so it can bring it to Alex.
  for (const d of Object.values(state.deliverables || {})) if (!d.archived && !told.has(`deliverable:${d.id}`))
    cmds.push(msg('local-head', d.work, { deliverable: d.id }, `New deliverable ${d.id} "${d.title}" from ${d.from} on ${d.work}: read it with the deliverables tool (id: ${d.id}) and tell Alex what it says; it's on the dashboard's Deliverables panel.`));
  let watches = fleet?.watches || {}, stallAlerts = [];
  if (fleet) {
    // W-569: a seat whose login expired takes no notices and says nothing; local-head hears once a day, for Alex.
    const day = new Date(fleet.now || Date.now()).toISOString().slice(0, 10);
    // W-1050: a Claude pane started outside its permission mode parks every tool call at a dialog (12-09: 86 blocks in 20 hours).
    for (const a of [...(fleet.others || []), ...fleet.units.flatMap(u => [u.supervisor, u.worker])].filter(Boolean)) {
      const w = wrongMode(a), key = w && `${a.label}/${a.session || a.terminal || day}/${w.mode}`;
      if (w && !told.has(`wrongMode:${key}`)) cmds.push(msg(cfg.triage?.seat || 'factory lead', null, { wrongMode: key }, `${a.label} runs Claude in "${w.mode}" permission mode, not "${w.expected}": its tool calls wait at permission dialogs. Restart it fresh (the factory starts seats with --permission-mode auto; an sbx worker restarts in bypass). If it comes back in "${w.mode}", Claude Code ignored the flag: tell factory-developer (W-1050).`));
    }
    for (const a of [...(fleet.others || []), ...fleet.units.flatMap(u => [u.supervisor, u.worker])].filter(a => a?.loginNeeded)) {
      const key = `${a.label}/${day}`;
      if (!told.has(`loginNeeded:${key}`)) cmds.push(msg('local-head', null, { loginNeeded: key }, `${a.label} needs a login: its pane shows "${a.loginNeeded}". It takes no factory notices until then. Ask Alex to log it in (${/sbx|docker/i.test(a.loginNeeded) ? '`sbx login` on the host' : `/login in the ${a.label} pane`}).`));
    }
    const stops = planWorkerStops({ units: fleet.units, others: fleet.others || [], works: state.work, watch: watches.workerStops, now: fleet.now, supervisors: cfg.supervisors });
    // The watch fires once per stop; a told-key check here would swallow a second stop on the same assignment.
    for (const d of stops.due)
      cmds.push(msg(d.to, d.work, { workerStop: `${d.work}/${d.assignment}` }, d.parked
        ? `${d.worker} worked on and stopped while ${d.work} ${d.assignment} is parked: it may have finished. Read its pane and report, check the PR head against what it reported, and record the result (done with that head) or park it again.`
        : `${d.worker} stopped while ${d.unsure ? `${d.assignment} are started (its job isn't known)` : `${d.work} ${d.assignment} is started`}: read its pane and record what it reported.`));
    const blocked = planBlockedWorkers({ units: fleet.units, works: state.work, watch: watches.blockedWorkers, now: fleet.now, supervisors: cfg.supervisors, alerted: alertedPanes(watches.blockedAlerts) });
    for (const d of blocked.due)
      cmds.push(msg(d.to, d.work, { workerBlocked: `${d.work}/${d.since}` }, `${d.worker} has been blocked at a dialog for 5+ min while ${d.work} is started: read its pane. A permission prompt is the agent unblocker's; a question is yours to answer.`));
    for (const d of finishedPanes({ works: state.work, supervisors: cfg.supervisors, others: fleet.others || [] }).filter(d => !told.has(`finishedPane:${d.key}`)))
      cmds.push(msg(d.to, d.work, { finishedPane: d.key }, `${d.worker} has no job left (its last, ${d.work} ${d.assignment}, is ${d.status}). Once its handoff is recorded and any uncommitted edits are saved as a patch or a pushed branch, close its pane (\`herdr pane close\` on the pane \`herdr agent list\` shows for it). Keep its worktree on disk.`));
    const sent = Object.fromEntries([...told].filter(k => k.startsWith('idleQueue:')).map(k => [k.slice(10), true]));
    const drain = fleet.drain || new Map();
    // A draining stream takes no new work: its supervisor hears once per crossing, and gets no "your stream is free" wake.
    // A crossing ends with a recycle or a lifted drain; the recycled sandbox keeps its name, so the key alone can't tell (W-551).
    for (const u of fleet.units) {
      const why = drain.get(u.supervisor?.label), key = `${u.worker?.label}/${u.worker?.sandbox || u.worker?.ref}`;
      const theirs = Object.values(state.messages).filter(m => m.to === u.supervisor?.label);
      const crossingTold = kind => { const t = theirs.filter(m => m.about?.[kind] === key).at(-1); return t && !theirs.some(m => (m.about?.recycled || m.about?.drainLifted) && m.at >= t.at); };
      const stop = fleet.stop?.get(u.supervisor?.label);
      if (stop && u.worker && !crossingTold('hardStop')) {
        const review = state.work[stop.work]?.assignments?.some(a => a.id === stop.assignment && a.kind === 'review');
        const resume = review ? 'Wait for the factory Resume notice before you brief the review again.' : 'After its recycled notice, brief a fresh worker from the handoff and clear the wait (waitingOn "clear").';
        cmds.push(msg(u.supervisor.label, stop.work, { hardStop: key }, `${u.worker.label} disk at ${Math.round(stop.diskPct * 100)}%, past the hard stop: a running job can fill it. Have your worker stop ${stop.work} ${stop.assignment} at its next checkpoint, commit and push, and write its handoff. Then park it: progress --stage blocked --waitingOn "disk recycle" --actor other. The factory recycles the worker. ${resume}`));
      }
      if (why && u.worker && !crossingTold('recycle')) cmds.push(msg(u.supervisor.label, null, { recycle: key }, `${why}. Finish the running job, then start nothing new: the factory recycles the worker between tasks and tells you when the fresh one is up.`));
      // A drain that lifts without a recycle is withdrawn, or the supervisor holds its queue for a recycle that won't come (W-537).
      if (why || !u.worker || !u.supervisor || !fleet.drainRead) continue;
      const to = u.supervisor.label, mine = Object.values(state.messages).filter(m => m.to === to && (!cfg.drainLiftSince || m.at >= cfg.drainLiftSince));
      const last = mine.filter(m => m.about?.recycle === key).at(-1);
      if (!last || told.has(`drainLifted:${last.id}`) || mine.some(m => m.about?.recycled && m.at >= last.at)) continue;
      const pct = fleet.health?.[u.id]?.diskPct;
      const disk = pct == null ? 'has no fresh reading yet' : `reads ${Math.round(pct * 100)}% now`;
      const reason = fleet.recycleBlocked?.has(to) ? `its recycle is blocked by work that must be kept, and its disk ${disk}, under the ${Math.round((fleet.hardStop ?? 0.9) * 100)}% hard stop, so it works on until that is pushed or discarded` : `its disk ${disk}, under the recycle threshold`;
      cmds.push(msg(to, null, { drainLifted: last.id }, `The drain on ${u.worker.label} (${last.id}) is over without a recycle: ${reason}. Take queued work again.`));
    }
    const idle = planIdleQueues({ units: fleet.units.filter(u => !drain.has(u.supervisor?.label) && !fleet.retuning?.has(u.supervisor?.label)), works: state.work, watch: watches.idleQueues, sent, now: fleet.now, supervisors: cfg.supervisors });
    const reviewHeadStreams = new Set(notifiedReviewHeads(idle.waiting, sent)
      .filter(d => cfg.reviewCanStart?.({ ...d, alreadyNotified: true }) != null).map(d => d.to));
    for (const d of idle.due.filter(d => !reviewHeadStreams.has(d.to) && (d.kind !== 'review' || (cfg.reviewCanStart?.(d) ?? true)))) cmds.push(msg(d.to, d.work, { idleQueue: d.key }, d.acked
      ? `You acked ${d.work}'s ${d.kind} (${d.assignment}) as received, but no assignment is recorded and your stream is free: brief your worker and record \`assign … --status started\` now.`
      : d.unacked ? `Your stream is free and ${d.work}'s dispatch (${d.assignment}) was never acked: read it, ack it and start it now.`
      : `Your stream is free and ${d.work} ${d.assignment} (${d.kind}) is queued on it: start it.`));
    // A seat with unread messages is the wake loop's to remind; this nudges only a seat with nothing new to read.
    const unread = new Set(Object.values(state.messages).filter(m => !m.ackedAt).map(m => m.to));
    const owners = planIdleOwners({ seats: (fleet.others || []).filter(a => !unread.has(a.label) && !isTrustedReviewSeat(a.label)), works: state.work, watch: watches.idleOwners, now: fleet.now });
    for (const d of owners.due) cmds.push(msg(d.to, d.work, { idleOwner: `${d.to}/${fleet.now}` }, `You're idle and own ${d.count} open record(s). Next: ${d.work} ${quote(d.title)}. Work it, or park it with progress waitingOn (what blocks it) so it stops counting.`));
    const dispatch = fleet.dispatch;
    const monitored = fleet.units.filter(u => cfg.supervisors.includes(u.supervisor?.label));
    const ready = dispatch ? new Set(monitored.filter(u => !dispatch.holds.has(u.supervisor?.label) && !streamHold(u, state.work)
      && ![u.supervisor, u.worker].some(a => a?.loginNeeded || a?.jobs > 0)).map(u => u.supervisor.label)) : new Set();
    const delivered = eligibleRequests(state.work, cfg.cutoff, cfg.supervisors).filter(r => ['review', 'fixes'].includes(r.type) && told.has(`requests:${r.key}`) && !idle.waiting.some(d => d.work === r.work && d.to === r.to))
      .map(r => ({ ...r, kind: r.type, assignment: r.request }));
    const result = dispatch ? dispatchCandidates(state.work, dispatch, ready, [...idle.waiting, ...delivered]) : { candidates: [], held: 0 };
    const slot = leadSlot(cfg.checkIn?.now)?.slice(0, 13);
    const health = dispatchHealth(watches.dispatchHealth, { now: cfg.checkIn?.now, candidates: result.candidates, held: monitored.length - ready.size + result.held,
      available: !!dispatch, allowAlert: !told.has(`checkIn:${slot}`) });
    stallAlerts = health.alerts;
    watches = { workerStops: stops.watch, blockedWorkers: blocked.watch, idleQueues: idle.watch, idleOwners: owners.watch, dispatchHealth: health.watch };
    const GHOST_GRACE_MS = 5 * 60000;
    // A started assignment whose owner has no pane will never report (W-178). A host worker's pane may carry only its agent name (M-9584). Stream workers have their own stop check.
    // ponytail: "sbx: " prefix stands in for "a stream's worker"; pass the worker labels if another worker naming appears.
    const live = new Set([...(fleet.others || []), ...fleet.units.flatMap(u => [u.supervisor, u.worker].filter(Boolean))].flatMap(a => [a.label, a.name]));
    const lead = cfg.triage?.seat || 'factory lead';
    for (const w of Object.values(state.work).filter(x => !['done', 'cancelled'].includes(x.phase))) for (const a of w.assignments || []) {
      const key = `${w.id}/${a.id}/v${a.version ?? 1}`;
      // A supervisor may record the worker before spawning its pane (host streams, W-417): give the pane time to appear.
      // Timed from when it last became started, so a restart after a block gets the same grace (W-497, W-805).
      if (fleet.now - Date.parse(enteredAt(a, 'started') || a.at) < GHOST_GRACE_MS) continue;
      if (a.status !== 'started' || !a.owner || live.has(a.owner) || (cfg.seats || []).includes(a.owner) || /^sbx: /.test(a.owner) || told.has(`ghost:${key}`)) continue;
      cmds.push(msg(lead, w.id, { ghost: key }, `${w.id} ${a.id} (${a.kind}) is started by ${a.owner}, but no pane has that label, so it will never report. Re-dispatch it or have it cancelled (factory developer: cancel).`));
    }
    // herdr can report a finished worker as working (a spinner left on screen); an unchanged pane is the tell.
    for (const u of fleet.units) {
      const since = fleet.quiet?.[u.id], job = u.worker?.status === 'working' && workerJob(u, state.work);
      if (since == null || !job || fleet.now - since < (cfg.quietMs ?? 30 * 60000)) continue;
      const key = `${job[0].id}/${job[1].id}/${since}`;
      if (!told.has(`quietWorker:${key}`)) cmds.push(msg(u.supervisor.label, job[0].id, { quietWorker: key }, `${u.worker.label} shows as working, but its pane hasn't changed for ${Math.round((fleet.now - since) / 60000)} min while ${job[0].id} ${job[1].id} is started: read its pane; if it finished, record what it reported.`));
    }
  }
  // A worker's own board note (sbx workers on the board) goes to its supervisor, which records what it means.
  // The board's own lines written under the worker's name (links, discovery bookkeeping) need no one (11-09: 31 of them).
  const BOOKKEEPING = /^(Updated links\.|Proposed from W-\d+\.|Out-of-scope discovery proposed as separate work: )/;
  for (const w of Object.values(state.work)) (w.updates || []).forEach((u, i) => {
    const sup = cfg.workers?.[u.by], key = `${w.id}/${i}`;
    if (!sup || BOOKKEEPING.test(u.text || '') || told.has(`workerNote:${key}`)) return;
    // The record's own stream hears it too when the worker wrote on another stream's record (W-288).
    for (const to of new Set([sup, routeOf(w, cfg.supervisors)])) if (to) cmds.push(msg(to, w.id, { workerNote: key }, `${u.by} on ${w.id}: ${u.text}`));
  });  // A worker job the worker never wrote on: its session may lack the board tools (W-218), or the brief never started.
  const workerOf = Object.fromEntries(Object.entries(cfg.workers || {}).map(([wk, sup]) => [sup, wk]));
  for (const w of Object.values(state.work)) {
    const worker = workerOf[w.stream];
    if (!worker || !cfg.now) continue;
    for (const a of w.assignments || []) {
      const since = enteredAt(a, 'started');
      const key = `${w.id}/${a.id}`;
      if (a.status !== 'started' || ![w.stream, worker].includes(a.owner) || !since || since < (cfg.workerSilentSince || '')
        || Date.parse(cfg.now) - Date.parse(since) < (cfg.workerSilentMs ?? 600000) || told.has(`workerSilent:${key}`)
        || (w.updates || []).some(u => u.by === worker && u.at >= since)) continue;
      cmds.push(msg(w.stream, w.id, { workerSilent: key }, `${w.id} ${a.id} started at ${since.slice(11, 16)}Z and ${worker} hasn't written on it. Check its pane: if it says the software-factory tools are missing, restart it (a fresh session loads them); if the brief never started, re-send it. Every brief asks for a progress note at start.`));
    }
  }

  // A building record whose request was acked "received" but never assigned holds its stream (dispatch counts it running).
  if (cfg.now) for (const w of Object.values(state.work)) {
    const r = (w.requests || []).at(-1), to = routeOf(w, cfg.supervisors), key = r && `${w.id}/${r.id}`;
    if (!to || !BUILDING.includes(w.phase) || r?.ack?.outcome !== 'received' || told.has(`heldIdle:${key}`)
      || Date.parse(cfg.now) - Date.parse(r.ack.at) < (cfg.heldIdleMs ?? 900000)
      || (w.assignments || []).some(a => LIVE_ASSIGNMENT.includes(a.status))) continue;
    cmds.push(msg(to, w.id, { heldIdle: key }, `${w.id} ${quote(w.title)} is in ${w.phase} with ${r.id} acked "received" and nothing assigned, so it holds your stream. Assign it, or if it waits on someone, park it (assign, then progress --stage blocked --waitingOn) so the stream takes other work.`));
  }
  // Board bugs reach the factory developer's pane like stream work reaches a supervisor (W-211): once per new record it
  // owns, and once per note someone else adds after developerSince. Parked records wait quietly.
  if (cfg.developer) for (const w of Object.values(state.work)) {
    if (![w.stream, w.owner].includes(cfg.developer) || ['done', 'cancelled'].includes(w.phase) || w.waitingOn) continue;
    if (!told.has(`devRecord:${w.id}`)) cmds.push(msg(cfg.developer, w.id, { devRecord: w.id }, `${w.id} ${quote(w.title)} is yours (factory developer): read it and work it, or park it with progress waitingOn.`));
    else {
      // Notes from before the record's own notice are its setup (created, owner set), which the notice already covers.
      const since = [cfg.developerSince || '', Object.values(state.messages).find(m => m.about?.devRecord === w.id)?.at || ''].sort().at(-1);
      (w.updates || []).forEach((u, i) => {
      if (i === 0 || u.by === cfg.developer || u.at <= since || told.has(`devNote:${w.id}/${i}`)) return;
      cmds.push(msg(cfg.developer, w.id, { devNote: `${w.id}/${i}` }, `${u.by} on ${w.id}: ${u.text}`));
      });
    }
  }
  // local-head's notes and Alex's dashboard notes carry his words (W-416, W-423): each reaches the record's supervisor,
  // never its worker (W-453), else its owner (with none: whoever proposed it, else the factory lead), open or done, once.
  for (const w of Object.values(state.work)) {
    const to = routeOf(w, cfg.supervisors) || w.owner || w.stream || (w.source?.type === 'agent' ? w.source.by : null) || cfg.triage?.seat || 'factory lead';
    if (!to || to === 'local-head' || to === cfg.developer) continue;
    (w.updates || []).forEach((u, i) => {
      if (!['local-head', 'Alex (dashboard)'].includes(u.by) || u.at < LOCAL_HEAD_NOTES_FROM || told.has(`localHeadNote:${w.id}/${i}`)) return;
      cmds.push(msg(to, w.id, { localHeadNote: `${w.id}/${i}` }, `${u.by === 'local-head' ? 'local-head' : 'Alex'} on ${w.id} ${quote(w.title)}${u.by === 'local-head' ? ' (for Alex)' : ''}: ${u.text}`));
    });
  }
  // New work waits in intake for triage (V1's triage runs are gone): tell the triage seat once per record.
  if (cfg.triage?.since) for (const w of Object.values(state.work))
    if (['intake', 'proposed'].includes(w.phase) && !w.reconciled && w.createdAt >= cfg.triage.since && !told.has(`intake:${w.id}`) && !(cfg.exclude || []).includes(w.id))
      cmds.push(msg(cfg.triage.seat, w.id, { intake: w.id }, `${w.id} ${quote(w.title)} is in intake: triage it (ready, clarify with a question for Alex, or leave in intake with a note).${dupeNote(w, state.work)}`));
  // The factory lead's check-in: at most one per 2-hour slot starting on odd UTC hours (Alex, 12-09, W-984).
  const hour = leadSlot(cfg.checkIn?.now)?.slice(0, 13);
  // Only when the board changed since the last one, plus a daily one at 09Z (11-09: 53 of 65 weekend check-ins found nothing).
  const last = Object.values(state.messages).filter(m => m.about?.checkIn).map(m => m.at).sort().at(-1);
  const changed = !last || hour?.endsWith('T09') || Object.values(state.work).some(w => (w.updatedAt || '') > last)
    || Object.values(state.questions).some(q => (q.at || '') > last || (q.answer?.at || '') > last);
  const checkIn = hour && changed && !told.has(`checkIn:${hour}`) && !told.has(`dispatchStall:${hour}`);
  const stall = stallAlerts.length && !told.has(`dispatchStall:${hour}`) ? `Eligible dispatch has stalled: ${stallAlerts.map(c => `${c.work} on ${c.to} (${c.reason})`).join('; ')}. Run your check-in and check the existing owner and worker before acting.` : '';
  if (checkIn || stall) cmds.push(msg(cfg.checkIn.seat, null, { ...(checkIn && { checkIn: hour }), ...(stall && { dispatchStall: hour }) },
    [checkIn && `Check-in ${hour}:00Z (every 2 hours): run your role file's check-in, file what you find as factory records, then ack this message. A slot with no record or question changed since the last check-in is skipped on purpose, apart from the daily 09Z one.`, stall].filter(Boolean).join(' ')));
  return { cmds, watches };
}

/** Unacked messages over `days` old to a seat neither configured nor running: retired seats, so they expire (W-578). */
export function expiredMessages(state, { known, running, nowMs, days = 7 }) {
  return Object.values(state.messages).filter(m => !m.ackedAt && !known.has(m.to) && !running.has(m.to) && nowMs - Date.parse(m.at) > days * 86400000).map(m => m.id);
}

/** W-638: a server start tells the factory lead at once to bring every seat back, instead of waiting for its check-in. */
export function restartCommands(state, { lead, bootAt }) {
  if (Object.values(state.messages).some(m => m.about?.restart === bootAt)) return [];
  return [msg(lead, null, { restart: bootAt }, `The factory server started at ${bootAt}. Run \`node ~/Code/repos/software-factory/bin/factory.mjs up\` now, with the Bash sandbox off (herdr's socket is outside it, W-1385), so every seat is running (it never restarts a running pane), then ack this message. Notices sent while a seat was down are waiting in its inbox.`)];
}
