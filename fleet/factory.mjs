import { codexOverrides } from './stream-tools.mjs';
import { streamAgent, seatTuning } from '../core/agents.mjs';
// The software factory's seats, and what it takes to bring each one up. Planners are pure; the effects take herdr as an argument.
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { streamBusy } from '../core/recycle.mjs';
import { exitChoice } from '../hosts/sbx.mjs';
export const ORCHESTRATOR_TAB = 'Orchestrator', WORKER_TAB = 'Worker', TERMINALS = 'Terminals';

/** The agent a seat runs: a stream's worker runs its `routing.supervisors[sup].agent` (default claude); every other seat is Claude. */
/** The agent running a seat, for waking it (W-565): its seat's kind, or for an sbx worker its sandbox's agent. */
export const seatAgent = (config, label) => { const s = seatsOf(config).find(x => x.label === label); return s?.kind === 'codex' ? 'codex' : s?.kind === 'sbx' ? agentOf(config, label) : 'claude'; };
export const agentOf = (config, label) => Object.values(config.routing?.supervisors || {}).some(s => s.worker === label) ? streamAgent(config.routing.supervisors, label)
  : (config.factory?.seats || []).find(s => s.label === label && s.kind === 'codex')?.kind || 'claude';
// Each agent's own quit command.
export const QUIT = { claude: '/exit', codex: '/quit' };

/** Fixed seats from `config.factory.seats`, plus a supervisor and sbx worker per stream in `routing.supervisors`. */
export function seatsOf(config) {
  const was = label => Object.entries(config.routing?.renamed || {}).filter(([, to]) => to === label).map(([from]) => from);
  const streams = Object.entries(config.routing?.supervisors || {}).filter(([, s]) => s.workspace).flatMap(([label, s]) => [
    { label, kind: s.supervisorKind || 'claude', role: 'stream-supervisor', workspace: s.workspace, tab: ORCHESTRATOR_TAB, ...(s.supervisorKind === 'codex' && config.streamTools && { codexArgs: codexOverrides(config.streamTools) }) },
    ...(s.worker ? [{ label: s.worker, kind: 'sbx', agent: agentOf(config, s.worker), workspace: s.workspace, tab: WORKER_TAB }] : []),
  ]);
  return [...(config.factory?.seats || []).filter(s => s.enabled !== false), ...streams].map(s => ({ ...s, was: was(s.label), tune: seatTuning(config, s) }));
}

// A renamed seat's pane may still carry its old label until up relabels it.
const paneOf = (seat, panes) => panes.find(x => x.label === seat.label) || panes.find(x => (seat.was || []).includes(x.label));

const running = (seat, argv) => ({
  shell: () => argv.includes(seat.expect),
  claude: () => /(^|[\s/])claude\b/.test(argv),
  codex: () => /(^|[\s/])codex\b/.test(argv),
  sbx: () => /\bsbx exec\b/.test(argv),
})[seat.kind]();
/** A pane whose foreground is a plain shell: something read, and no agent, bridge or sbx session in it. Pure. */
export const atShellArgv = argv => !!argv && !/bridge\.mjs|\bsbx\b|(^|[\s/])(codex|claude|node)\b/.test(argv);
/** Which agent a pane is running, whatever its seat says (a seat can switch between them, W-557). */
const agentIn = argv => /(^|[\s/])codex\b/.test(argv) ? 'codex' : /(^|[\s/])claude\b/.test(argv) ? 'claude' : null;
const isAgent = seat => ['claude', 'codex'].includes(seat.kind);

/**
 * @param seats from seatsOf
 * @param panes [{pane, label, agentName, workspace, tab, argv}] argv: the pane's foreground command lines, joined
 * @returns [{seat, pane, action, rename, why}] action: none | run | start | reconnect | adopt | create | report-*
 */
/** The session a `claude --resume <id>` pane runs, or null. */
export const resumedSession = argv => String(argv || '').match(/(?:--resume|-r)[ =]([0-9a-f]{8}-[0-9a-f-]{27})/)?.[1] || null;
/** The role a Claude session transcript last recorded: a resumed session keeps it with no --agent on its argv (W-672). */
export const agentSettingIn = transcript => [...String(transcript).matchAll(/"agentSetting":"([^"]+)"/g)].at(-1)?.[1] || null;

export function planFactory(seats, panes) {
  return seats.map(seat => {
    const p = paneOf(seat, panes) || panes.find(x => !x.label && x.agentName === seat.label);
    if (!p && seat.kind === 'sbx' && seat.sandbox) return { seat, action: 'adopt', why: `pane gone; moving sandbox ${seat.sandbox} into a new pane in ${seat.workspace} / ${seat.tab}` };
    if (!p) return seat.workspace === TERMINALS || seat.kind === 'sbx'
      ? { seat, action: 'report-missing', why: seat.kind === 'sbx' ? 'no worker pane; creating a sandbox is Alex\'s call' : 'Terminals is Alex\'s; start it there yourself' }
      : { seat, action: 'create', why: `new pane in ${seat.workspace} / ${seat.tab}` };
    // An agent started by hand has no herdr name, and `herdr agent prompt <seat>` finds agents by name (W-495).
    const name = ['claude', 'codex'].includes(seat.kind) && running(seat, p.argv) && p.agentName !== slug(seat.label) ? slug(seat.label) : undefined;
    const base = { seat, pane: p.pane, rename: p.label !== seat.label, ...(name ? { name } : {}) };
    if (p.workspace !== seat.workspace) return { ...base, action: 'report-misplaced', why: `in ${p.workspace}, the manifest says ${seat.workspace}` };
    if (!running(seat, p.argv) && seat.workspace === TERMINALS) return { ...base, action: 'report-stopped', why: `stopped; Terminals is Alex's, run \`${seat.run}\` there` };
    // Its herdr name held by an agent in another pane (W-525: panes relabelled by hand): starting it can only fail.
    const holder = ['claude', 'codex'].includes(seat.kind) && !running(seat, p.argv) && panes.find(x => x.pane !== p.pane && x.agentName === slug(seat.label));
    if (holder) return { ...base, action: 'report-name-taken', why: `its herdr name "${slug(seat.label)}" is held by the pane labelled "${holder.label}" (${holder.pane}); rename that agent (herdr agent rename ${holder.pane} <its own name>) or relabel the panes, then run up again` };
    // Switched agents with the old one still up: starting would type into it. Stop it first (down), or let the seat restart do it.
    if (isAgent(seat) && !running(seat, p.argv) && agentIn(p.argv)) return { ...base, action: 'report-kind', why: `running ${agentIn(p.argv)}, the config says ${seat.kind}; it switches at the seat restart's next gap, or stop it (factory.mjs down) and run up` };
    if (!running(seat, p.argv)) return { ...base, action: { shell: 'run', sbx: 'reconnect' }[seat.kind] || 'start', why: 'pane is up, its process is not' };
    if (seat.kind === 'claude' && seat.role && !p.argv.includes(`--agent ${seat.role}`) && p.agentSetting !== seat.role) return { ...base, action: 'report-role', why: `running without --agent ${seat.role}; restart it fresh to load the role` };
    // Codex has no --agent: a fresh Codex seat's first prompt names its role file (W-891 item 5); a resumed chat carries its own.
    if (seat.kind === 'codex' && seat.role && !seat.resume && !p.argv.includes(`/agents/${seat.role}.md`)) return { ...base, action: 'report-role', why: `its first prompt doesn't name ${seat.role}.md; restart it fresh to load the role` };
    return { ...base, action: 'none', why: 'running' };
  });
}

/**
 * Tear-down order: sbx workers, supervisors, the other seats, the board server, then local-head if asked.
 * @returns [{seat, pane, action}] action: stop | skip-stopped | skip-missing
 */
// Seats marked `stays` (local-head, the factory developer, the agent unblocker and its alert script) outlive `down` (Alex, 11-09).
export function planStop(seats, panes, { serverLabel, all = false } = {}) {
  const rank = s => s.kind === 'sbx' ? 0 : s.role === 'stream-supervisor' ? 1 : s.label === serverLabel ? 3 : s.label === 'local-head' ? 4 : 2;
  return seats.filter(s => all || !s.stays)
    .map(seat => ({ seat, p: paneOf(seat, panes) }))
    .sort((a, b) => rank(a.seat) - rank(b.seat))
    .map(({ seat, p }) => ({ seat, pane: p?.pane, action: !p ? 'skip-missing' : running(seat, p.argv) || (isAgent(seat) && agentIn(p.argv)) ? 'stop' : 'skip-stopped' }));
}

const QUIET_SHELL = ['--env', 'DISABLE_AUTO_UPDATE=true'];

/**
 * A pane for a new seat: the seat's tab if it has room (3 panes per tab), else a new tab. Reads herdr fresh each call,
 * so seats created in one run share the workspace the first one made; a new workspace's own first tab becomes the seat's tab.
 * @param herdr (...args) => parsed herdr result @returns pane id
 */
export async function slotFor(seat, herdr, cwd = seat.cwd) {
  const [{ panes }, { tabs }, { workspaces }] = await Promise.all(['pane', 'tab', 'workspace'].map(k => herdr(k, 'list')));
  const firstPane = async tabId => (await herdr('pane', 'list')).panes.find(p => p.tab_id === tabId).pane_id;
  let w = workspaces.find(x => x.label === seat.workspace);
  if (!w) {
    w = (await herdr('workspace', 'create', '--label', seat.workspace, '--cwd', cwd, ...QUIET_SHELL, '--no-focus')).workspace;
    const t = (await herdr('tab', 'list')).tabs.find(x => x.workspace_id === w.workspace_id);
    await herdr('tab', 'rename', t.tab_id, seat.tab);
    return firstPane(t.tab_id);
  }
  const t = tabs.find(x => x.workspace_id === w.workspace_id && x.label === seat.tab && x.pane_count < 3);
  const anchor = t && panes.find(p => p.tab_id === t.tab_id);
  if (anchor) return (await herdr('pane', 'split', anchor.pane_id, '--direction', 'right', '--cwd', cwd, ...QUIET_SHELL, '--no-focus')).pane.pane_id;
  const label = tabs.some(x => x.workspace_id === w.workspace_id && x.label === seat.tab) ? `${seat.tab} 2` : seat.tab;
  const created = await herdr('tab', 'create', '--workspace', w.workspace_id, '--label', label, '--cwd', cwd, ...QUIET_SHELL, '--no-focus');
  return firstPane(created.tab.tab_id);
}

/**
 * Claude seats due their daily fresh start (Alex, 11-09: seats that ran 3 to 4 days got expensive). sbx workers recycle
 * between jobs instead (core/recycle.mjs).
 * @param agents [{label, ref, status}] from the fleet read @param state {messages, work}
 * @param opts {now, hourUtc, enabled, done: {label: 'YYYY-MM-DD' last restarted}} @returns [{seat, pane}]
 */
export function planSeatRestarts(seats, agents, state, { now, hourUtc = 10, enabled = false, done = {}, toolsOf = null, toolsDone = {}, failedAt = {}, retryMs = 1800000, context = {}, contextTokens = {}, contextDone = {}, launched = {}, failover = false, quotaHeld = false }) {
  if (quotaHeld) return []; // W-1232: both providers out of quota, so no seat starts
  // From the quiet hour on, so a seat busy through it restarts at its first idle gap that day (W-879).
  const day = String(now).slice(0, 10), daily = new Date(now).getUTCHours() >= hourUtc;
  if (!enabled) return [];
  const resting = s => failedAt[s.label] && Date.parse(now) - Date.parse(failedAt[s.label].at) < retryMs;
  // A seat whose role's board tools changed since it started (W-431) restarts at its next gap, whatever the hour.
  // So does a seat whose pane runs the other agent (W-557: switched in config).
  const switched = s => { const a = agents.find(x => x.label === s.label); return !!a?.agent && a.agent !== s.kind; };
  const due = s => (daily && done[s.label] !== day) || (!!toolsOf && toolsDone[s.label] !== toolsOf(s)) || switched(s) || overContext(s) || staleLaunch(s, launched[s.label]);
  // W-879: a seat whose context passed its role's limit rolls over at its next safe gap, once per session.
  // An hour between rollovers, so a seat that reads a huge handoff at start can't restart at every gap.
  const overContext = s => { const c = context[s.label], lim = contextTokens[s.role], last = contextDone[s.label];
    return !!(lim && c?.tokens >= lim && last?.sid !== c.sid && !(last && Date.parse(now) - Date.parse(last.at) < 3600000)); };
  // A restart that left its pane at the shell (W-879): the fleet no longer lists the seat, so start it again, start only.
  const restartable = seats.filter(s => isAgent(s) && !s.resume && !s.stays);
  const down = restartable.filter(s => failedAt[s.label]?.pane && !resting(s) && !agents.some(a => a.label === s.label && a.agent)).map(seat => ({ seat, pane: failedAt[seat.label].pane, startOnly: true }));
  return [...down, ...restartable.filter(s => due(s) && !resting(s)).flatMap(seat => {
    const a = agents.find(x => x.label === seat.label);
    // A Claude seat out of quota may sit at its limit menu (blocked); in a failover that is a safe gap too.
    if (!a || !(['idle', 'done'].includes(a.status) || (failover && switched(seat) && a.status === 'blocked'))) return [];
    // A seat on the wrong agent can't be woken to read its inbox, so unread messages wait for the switched session.
    if (!switched(seat) && Object.values(state.messages).some(m => m.to === seat.label && !m.ackedAt)) return [];
    // W-1232: a supervisor out of Claude quota can't finish its job, so a failover switches it mid-job; its handoff carries the job.
    if (seat.role === 'stream-supervisor' && streamBusy(state.work, seat.label) && !(failover && switched(seat))) return [];
    return [{ seat, pane: a.ref }];
  })];
}

const pause = ms => new Promise(r => setTimeout(r, ms));
const home = p => String(p || '~/Code').replace(/^~/, os.homedir());
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
/** The pane's foreground command lines, joined. */
export const processesOf = async (herdr, pane) => (await herdr('pane', 'process-info', '--pane', pane).catch(() => null))?.process_info?.foreground_processes || [];
export const joinArgv = procs => procs.map(x => (x.argv || []).join(' ')).join(' | ');
export const argvOf = async (herdr, pane) => joinArgv(await processesOf(herdr, pane));
/** A Claude pane's session: --resume <id> on its argv, else Claude's own pid record, since a bare --resume picks from a list (W-1498). */
export const claudeSession = (procs, sessionOfPid) => resumedSession(joinArgv(procs)) || procs.filter(p => p.argv?.[0] === 'claude').map(p => sessionOfPid(p.pid)).find(Boolean) || null;

/** The arguments a seat's agent starts with (pure). */
export function seatArgs(seat, pane) {
  const own = seat.kind === 'codex' ? ['-c', `shell_environment_policy.set.HERDR_PANE_ID="${pane}"`, '-c', `mcp_servers.software-factory.env.HERDR_PANE_ID="${pane}"`, '-c', 'check_for_update_on_startup=false', ...(seat.codexArgs || []), ...(seat.tune?.model ? ['-c', `model="${seat.tune.model}"`] : []), ...(seat.tune?.effort ? ['-c', `model_reasoning_effort="${seat.tune.effort}"`] : [])] : [];
  return seat.kind === 'codex' ? (seat.resume ? ['resume', ...own, seat.resume] : seat.role ? [...own,`You are the "${seat.label}" seat of the software factory. Read ${os.homedir()}/Code/.claude/agents/${seat.role}.md now and act as that role for this whole session. Your factory tools are the software-factory MCP tools; the factory knows your seat from your pane label.`]
      // W-1229: a seat with no role file (the agent unblocker) still needs its pane and model; its policy is its ~/Code/CLAUDE.md section.
      : [...own, `You are the "${seat.label}" seat of the software factory. Your policy is the section of ${os.homedir()}/Code/CLAUDE.md for a pane labelled "${seat.label}"; read it now and follow it for this whole session. Then wait for your next prompt.`])
    : ['--permission-mode', 'auto', ...(seat.tune?.model ? ['--model', seat.tune.model] : []), ...(seat.tune?.effort ? ['--effort', seat.tune.effort] : []), ...(seat.role ? ['--agent', seat.role] : [])];
}

/** A Claude seat whose running command line is not its launch line (auto mode, its model): it restarts at its next gap (Alex 12-10, M-9531). */
export const staleLaunch = (seat, argv) => seat.kind === 'claude' && argv != null && !argv.includes(['claude', ...seatArgs(seat)].join(' '));

/** Start a seat's process in its pane, as `factory.mjs up` does. */
export async function startSeat(seat, pane, herdr) {
  if (seat.kind === 'shell') return herdr('pane', 'run', pane, `cd ${JSON.stringify(home(seat.cwd))} && ${seat.run.replace(/~\//g, `${os.homedir()}/`)}`);
  // Codex has no --agent: a fresh Codex seat is told its role file as its first prompt (W-557).
  // Codex sessions run in one shared app-server daemon whose environment names the pane that started it, so each Codex
  // seat is told its own pane, for its commands and for the factory server that finds its seat by pane (W-560, W-557).
  // No "Update available" dialog parks a host Codex seat at start; W-299 covers sbx workers (W-669).
  const args = seatArgs(seat, pane);
  await pause(4000); // a fresh shell isn't ready for agent start straight away
  try { return await herdr('agent', 'start', slug(seat.label), '--kind', seat.kind, '--pane', pane, '--', ...args); }
  catch (e) {
    // herdr can exit non-zero for a Codex start that did start (W-557): the pane's process is the truth.
    await pause(3000);
    if (isAgent(seat) && agentIn(await argvOf(herdr, pane)) === seat.kind) return { startedDespite: e.message };
    throw e;
  }
}

/** Whether a just-started seat still runs its agent 20 s on: running isn't started, an agent can die at boot (W-879). */
export async function seatUp(seat, pane, herdr, wait = 20000) {
  await pause(wait);
  return agentIn(await argvOf(herdr, pane)) === seat.kind;
}

/** Stop a seat's process, keeping its pane; true once it is down within 30 s. */
export async function stopSeat(seat, pane, herdr, argv = null) {
  // An agent seat quits with the agent actually running there, which differs from its kind mid-switch (W-557).
  const was = isAgent(seat) ? agentIn(argv ?? await argvOf(herdr, pane)) || seat.kind : null;
  const down = a => isAgent(seat) ? !agentIn(a) : !running(seat, a);
  const quit = QUIT[was || seat.agent || seat.kind] || QUIT.claude;
  if (seat.kind === 'shell') await herdr('pane', 'send-keys', pane, 'ctrl+c');
  else { await herdr('pane', 'send-keys', pane, 'esc'); await pause(1000); await herdr('pane', 'send-text', pane, quit); await pause(500); await herdr('pane', 'send-keys', pane, 'enter'); }
  for (let i = 0; i < 30; i++) {
    await pause(1000);
    if (down(await argvOf(herdr, pane))) return true;
    if (seat.kind === 'shell') continue;
    // Claude's "Background work is running" dialog (Alex, 11-06), or Codex's dropped Enter (W-652, 12-04).
    const screen = await promisify(execFile)('herdr', ['pane', 'read', pane, '--source', 'visible'], { timeout: 5000 }).then(r => r.stdout, () => '');
    const key = exitChoice(screen, quit);
    if (key === 'retype') { await herdr('pane', 'send-keys', pane, 'ctrl+u'); await herdr('pane', 'send-text', pane, quit); await pause(500); await herdr('pane', 'send-keys', pane, 'enter'); }
    else if (key) await herdr('pane', 'send-keys', pane, key);
  }
  return false;
}

/** Running claude/codex seats whose herdr agent isn't named for the seat (started by hand): [{ref, label, name}] to rename. */
// W-859: sbx workers too: a recycle or reconnect starts their agent unnamed, and supervisors prompt them by name.
export const seatRenames = (seats, agents) => seats.filter(s => ['claude', 'codex', 'sbx'].includes(s.kind)).flatMap(s => {
  const a = agents.find(x => x.label === s.label && x.agent);
  return a && a.name !== slug(s.label) ? [{ ref: a.ref, label: s.label, name: slug(s.label) }] : [];
});
