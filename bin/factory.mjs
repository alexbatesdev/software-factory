#!/usr/bin/env node
// The software factory's seats. Run from a Terminals shell, outside the factory:
//   node bin/factory.mjs                         show each seat and what `up` would do
//   node bin/factory.mjs up                      sync skills and standards, then start what's stopped, create what's missing (never restarts a running pane)
//   node bin/factory.mjs down [--all] [--yes]    stop every seat's process except those marked stays (--all: those too), keep its pane for `up`
//   node bin/factory.mjs check                   read-only: replay data/factory.db under this checkout's code; exits 1 if it fails (run before replacing the server, W-840)
//   node bin/factory.mjs rename                  with the server down: move the board's records to routing.renamed's new labels
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { herdrRaw as herdr } from '../fleet/herdr.mjs';
import { toolsDrift } from '../fleet/stream-tools.mjs';
import { seatsOf, planFactory, planStop, slotFor, startSeat, stopSeat, argvOf as argvIn, processesOf, joinArgv, claudeSession, agentSettingIn, atShellArgv } from '../fleet/factory.mjs';
import { bridgeLine, adoptSandbox, sandboxOf, restoreBaseline, settleReconnected, warm } from '../hosts/sbx.mjs';
import { openStore, replayCheck } from '../core/store.mjs';
import { syncStandards } from '../hosts/standards.mjs';
import { execFileSync } from 'node:child_process';
import { oversizedHandoffs, HANDOFF_BYTES } from '../fleet/context.mjs';

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const [cmd = 'status', ...flags] = process.argv.slice(2);
const home = p => String(p || '~/Code').replace(/^~/, os.homedir());
// Each worker's sandbox, kept while its pane exists, so a worker whose pane herdr lost can be adopted into a new one.
const SANDBOXES = path.join(ROOT, 'data/sandboxes.json');
const known = (() => { try { return JSON.parse(fs.readFileSync(SANDBOXES, 'utf8')); } catch { return {}; } })();
const seats = seatsOf(config).map(s => s.kind === 'sbx' && known[s.label] ? { ...s, sandbox: known[s.label] } : s);
const serverLabel = seats.find(s => s.expect === 'live.mjs')?.label;

const argvOf = pane => argvIn(herdr, pane);
const PROJECTS = path.join(os.homedir(), '.claude/projects');
const pidSession = pid => { try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude/sessions', `${pid}.json`), 'utf8')).sessionId; } catch { return null; } };
const agentSettingOf = procs => {
  const id = claudeSession(procs, pidSession);
  if (!id) return null;
  const dir = (() => { try { return fs.readdirSync(PROJECTS); } catch { return []; } })().find(d => fs.existsSync(path.join(PROJECTS, d, `${id}.jsonl`)));
  return dir ? agentSettingIn(fs.readFileSync(path.join(PROJECTS, dir, `${id}.jsonl`), 'utf8')) : null;
};

async function observe() {
  const [{ panes }, { agents }, { tabs }, { workspaces }] = await Promise.all(['pane', 'agent', 'tab', 'workspace'].map(k => herdr(k, 'list')));
  const ws = new Map(workspaces.map(w => [w.workspace_id, w])), tb = new Map(tabs.map(t => [t.tab_id, t])), ag = new Map(agents.map(a => [a.pane_id, a]));
  const out = await Promise.all(panes.map(async p => {
    return { pane: p.pane_id, label: p.label || '', agentName: ag.get(p.pane_id)?.name, status: ag.get(p.pane_id)?.agent_status, focused: p.focused,
      workspaceId: p.workspace_id, tabId: p.tab_id, workspace: ws.get(p.workspace_id)?.label || '', tab: tb.get(p.tab_id)?.label || '',
      procs: await processesOf(herdr, p.pane_id) };
  }));
  for (const p of out) { p.argv = joinArgv(p.procs); p.agentSetting = agentSettingOf(p.procs); delete p.procs; }
  return { panes: out, tabs, workspaces };
}

async function remember(seen) {
  for (const s of seats.filter(x => x.kind === 'sbx')) {
    const p = seen.panes.find(x => x.label === s.label || s.was.includes(x.label));
    const box = p && await sandboxOf(p.pane);
    if (box) known[s.label] = s.sandbox = box;
  }
  fs.writeFileSync(SANDBOXES, JSON.stringify(known, null, 2) + '\n');
}

// The plugin's own start line (HERDR_AGENT set, so herdr sees the agent's status); its start mode reuses an existing sandbox.
// Typed only at a shell: into a live agent the bridge line lands as a prompt (W-652: sbx: stream-2 12-07 22:38Z ran it as a task).
const attach = async pane => {
  const argv = await argvOf(pane);
  if (!atShellArgv(argv)) throw new Error(`not at a shell (${argv.slice(0, 80) || 'process unreadable'}), so the bridge line wasn't typed; run up again once it is`);
  return herdr('pane', 'run', pane, await bridgeLine({ ref: pane }));
};

// Every agent starts on current context (Alex, 11-09): built-rails skills into ~/Code, Claude's skills into Codex,
// Benny's standards into the mirror workers read. A failed step is reported; it never blocks the seats.
function syncContext() {
  for (const script of ['sync-peer-skills.sh', 'sync-codex-skills.sh']) {
    try { execFileSync('bash', [path.join(os.homedir(), 'Code/.claude', script)], { stdio: 'inherit' }); console.log(`synced  ${script}`); }
    catch (e) { console.log(`WARN    ${script} failed: ${e.message.split('\n')[0]}`); }
  }
  try { const n = syncStandards(); console.log(`synced  standards${n.length ? ` (${n.join(', ')})` : ' (unchanged)'}`); }
  catch (e) { console.log(`WARN    standards: ${e.message}`); }
}

async function up(apply) {
  if (apply) syncContext();
  const seen = await observe(), home0 = seen.panes.find(p => p.focused);
  await remember(seen);
  for (const s of planFactory(seats, seen.panes)) {
    console.log(`${s.action.padEnd(16)} ${s.seat.label.padEnd(28)} ${s.seat.workspace} / ${s.seat.tab}${s.rename ? ' (label it)' : ''}${s.name ? ` (name its agent ${s.name})` : ''}: ${s.why}`);
    if (apply && s.name) await herdr('agent', 'rename', s.pane, s.name);
    if (!apply || s.action === 'none' || s.action.startsWith('report')) { if (apply && s.rename && s.pane) await herdr('pane', 'rename', s.pane, s.seat.label); continue; }
    try {
      const fresh = ['create', 'adopt'].includes(s.action);
      const pane = fresh ? await slotFor(s.seat, herdr, home(s.seat.cwd)) : s.pane;
      if (s.rename || fresh) await herdr('pane', 'rename', pane, s.seat.label);
      if (s.action === 'adopt') {
        const { panes } = await herdr('pane', 'list');
        await adoptSandbox(s.seat.sandbox, pane, panes.find(p => p.pane_id === pane).workspace_id, { livePanes: panes.map(p => p.pane_id) });
        await restoreBaseline(s.seat.sandbox, s.seat.agent);
      }
      // Started first, so the bridge finds it running; attached at once, before its 30 s idle auto-stop (W-707).
      const known = s.action === 'reconnect' && s.seat.kind === 'sbx' ? await sandboxOf(pane) : null;
      if (known) await warm(known).catch(e => console.log(`  WARN starting ${known}: ${e.message.split('\n').at(-1)}`));
      if (['reconnect', 'adopt'].includes(s.action)) await attach(pane); else await startSeat(s.seat, pane, herdr);
      // A reconnect may have created the sandbox afresh, with none of the factory's baseline (W-706).
      if (s.action === 'reconnect') {
        const sandbox = known || await sandboxOf(pane);
        if (sandbox) console.log(`  ${(await settleReconnected({ ref: pane, sandbox, agent: s.seat.agent, label: s.seat.label })).detail}`);
        else console.log(`  WARN no sandbox mapped to ${pane}; restore its baseline by hand`);
      }
      console.log(`  done: ${pane}`);
    } catch (e) { console.log(`  failed: ${e.message}`); }
  }
  if (apply && home0) await herdr('workspace', 'focus', home0.workspaceId).catch(() => {});
  if (!apply) console.log('\nNothing changed. `up` carries this out, `down` stops every seat.');
}

async function down() {
  const seen = await observe();
  await remember(seen);
  const plan = planStop(seats, seen.panes, { serverLabel, all: flags.includes('--all') || flags.includes('--with-local-head') });
  const status = l => seen.panes.find(p => p.label === l)?.status || '-';
  for (const s of plan) console.log(`${s.action.padEnd(14)} ${s.seat.label.padEnd(28)} ${s.seat.kind.padEnd(6)} ${status(s.seat.label)}`);
  const busy = plan.filter(s => s.action === 'stop' && status(s.seat.label) === 'working').map(s => s.seat.label);
  if (busy.length) console.log(`\nStill working: ${busy.join(', ')}. Anything not in a handoff file is lost.`);
  if (!flags.includes('--yes')) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ok = (await rl.question('\nStop these? [y/N] ')).trim().toLowerCase() === 'y'; rl.close();
    if (!ok) return console.log('Nothing stopped.');
  }
  const failed = [];
  for (const s of plan.filter(x => x.action === 'stop')) {
    const stopped = await stopSeat(s.seat, s.pane, herdr);
    console.log(`${stopped ? 'stopped' : 'STILL UP'.padEnd(7)} ${s.seat.label}${stopped ? '' : ' (look for a dialog in its pane)'}`);
    if (!stopped) failed.push(s.seat.label);
  }
  console.log(failed.length ? `\nStill running: ${failed.join(', ')}. Stop them by hand, then re-run down (it skips what's stopped).` : '\nEvery seat is stopped. Bring it back with `node bin/factory.mjs up`.');
}

async function rename() {
  const server = planStop(seats.filter(s => s.label === serverLabel), (await observe()).panes)[0];
  if (server?.action === 'stop') { console.log(`The factory server (${serverLabel}) is running; run \`down\` first.`); process.exit(1); }
  const db = path.join(ROOT, 'data/factory.db'), backup = path.join(ROOT, 'data/spamton-factory-pre-rename.db');
  fs.copyFileSync(db, backup);
  const store = openStore(db, { supervisors: Object.keys(config.routing.supervisors) });
  for (const [from, to] of Object.entries(config.routing.renamed || {}).filter(([k]) => k !== '_doc')) {
    if (!JSON.stringify(store.state).includes(JSON.stringify(from))) { console.log(`skip  ${from}: not in the factory`); continue; }
    store.append({ kind: 'rename_seat', payload: { from, to } }, { now: new Date().toISOString(), by: 'factory.mjs rename' });
    console.log(`moved ${from} -> ${to}`);
  }
  const same = JSON.stringify(store.replay()) === JSON.stringify(store.state);
  store.close();
  console.log(same ? `Replay matches. Backup: ${backup}` : `REPLAY DIFFERS: restore ${backup} over ${db} before starting the server.`);
  if (!same) process.exit(1);
}

if (cmd === 'check') {
  const r = replayCheck(path.join(ROOT, 'data/factory.db'), { supervisors: Object.keys(config.routing.supervisors) });
  console.log(r.ok ? `Replay OK: ${r.events} events fold under this code.` : `REPLAY FAILS at event ${r.seq}${r.target ? ` (${r.target})` : ''}: ${r.error}. Don't restart the server onto this code.`);
  const plans = path.join(os.homedir(), 'Code/plans'), big = oversizedHandoffs(fs.readdirSync(plans).map(name => ({ name, size: fs.statSync(path.join(plans, name)).size, mtimeMs: fs.statSync(path.join(plans, name)).mtimeMs })), Date.now());
  for (const f of big) console.log(`WARN handoff over ${HANDOFF_BYTES / 1024} KB (W-879: current state and pointers only; history in a -history.md beside it): ~/Code/plans/${f.name} ${Math.round(f.size / 1024)} KB`);
  process.exit(r.ok ? 0 : 1);
}
// Alex 12-08: queue a restart; the factory runs it at its next quiet moment. node bin/factory.mjs restart "<what it loads>"
else if (cmd === 'restart') {
  const reason = process.argv.slice(3).join(' ').trim(), pane = process.env.HERDR_PANE_ID;
  const by = (pane && (await herdr('pane', 'list').catch(() => ({ panes: [] }))).panes.find(p => p.pane_id === pane)?.label) || 'factory.mjs restart';
  if (!reason) { console.error('usage: node bin/factory.mjs restart "<what it loads, e.g. caf01b3 for W-910>"'); process.exit(2); }
  const r = await fetch('http://127.0.0.1:4848/api/restart', { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1' }, body: JSON.stringify({ reason, by }) }).catch(e => ({ ok: false, statusText: e.message }));
  if (!r.ok) { console.error(`not queued: ${r.statusText || r.status} ${await r.text?.().catch(() => '') || ''}`); process.exit(1); }
  const q = (await r.json()).restart;
  console.log(`Restart queued (since ${q.at}, by ${q.by.join(', ')}). The factory runs it when the repo is clean, no agent is working and no stream has a job running; the dashboard shows what it waits on.`);
}
else if (cmd === 'down') await down();
else if (cmd === 'rename') await rename();
else if (cmd === 'up' || cmd === 'status') {
  await up(cmd === 'up').catch(e => { if (!e.sandboxed) throw e; console.error(e.message); process.exit(1); });
  // W-686: a stream's tooling comes from config.streamTools; a Claude role file that drifts from it is reported here.
  if (config.streamTools) {
    const d = toolsDrift(fs.readFileSync(path.join(os.homedir(), 'Code/.claude/agents/stream-supervisor.md'), 'utf8'), config.streamTools);
    if (d.missing.length || d.extra.length) console.log(`stream-supervisor.md tools drift from config.streamTools (missing: ${d.missing.join(', ') || 'none'}; extra: ${d.extra.join(', ') || 'none'}): node bin/stream-tools.mjs --script <path> writes the fix for Alex`);
  }
}
else { console.error(`unknown command ${cmd}: status | up | down | rename | check | restart`); process.exit(2); }
