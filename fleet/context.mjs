// W-879: how full a seat's context is now: the last request's input tokens (cache included), never the session's total.
import { openSync, readSync, closeSync, fstatSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

/** The last request's context size in a session log's tail, or null. Pure. */
export function lastContext(kind, tail) {
  const lines = String(tail).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(kind === 'codex' ? '"token_count"' : '"usage"')) continue;
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (kind === 'codex') { const n = e.payload?.info?.last_token_usage?.input_tokens; if (n) return n; continue; }
    const u = e.message?.usage;
    if (e.type === 'assistant' && u && !e.isSidechain) return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  }
  return null;
}

const found = new Map();
/** A session's log file: Codex under ~/.codex/sessions/YYYY/MM/DD, Claude under ~/.claude/projects/<dir>. */
export function sessionFile(kind, sid, home = os.homedir()) {
  const key = `${kind}:${sid}`;
  if (found.has(key) && existsSync(found.get(key))) return found.get(key);
  const dirs = kind === 'codex'
    ? (() => { const root = join(home, '.codex/sessions'), out = []; const ls = d => { try { return readdirSync(d).sort().reverse(); } catch { return []; } };
      for (const y of ls(root).slice(0, 2)) for (const m of ls(join(root, y)).slice(0, 3)) for (const d of ls(join(root, y, m))) out.push(join(root, y, m, d)); return out; })()
    : (() => { const root = join(home, '.claude/projects'); try { return readdirSync(root).map(d => join(root, d)); } catch { return []; } })();
  for (const d of dirs) {
    let names; try { names = readdirSync(d); } catch { continue; }
    const n = names.find(f => kind === 'codex' ? f.endsWith(`${sid}.jsonl`) : f === `${sid}.jsonl`);
    if (n) { found.set(key, join(d, n)); return join(d, n); }
  }
  return null;
}

/** The seat's context size now, from the last 512 KB of its session log; null when there's no log or no reading. */
export function contextTokens(kind, sid, home) {
  const f = sid && sessionFile(kind, sid, home);
  if (!f) return null;
  return lastContext(kind, tailOf(f, 1 << 19));
}

function tailOf(f, max) {
  const fd = openSync(f, 'r');
  try {
    const size = fstatSync(fd).size, len = Math.min(size, max), buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}

/** A Claude session's permission mode now, from its log's last "permissionMode" (W-1050); null when there's none. */
export const lastPermissionMode = tail => [...String(tail).matchAll(/"permissionMode":"(\w+)"/g)].at(-1)?.[1] || null;
// It is written only on prompt rows, so a long turn can push it out of any tail: each file is read once, then only what grew.
const modes = new Map();
export function permissionMode(sid, home) {
  const f = sid && sessionFile('claude', sid, home);
  if (!f) return null;
  const fd = openSync(f, 'r');
  try {
    const size = fstatSync(fd).size, seen = modes.get(f);
    let { at, mode } = seen && seen.at <= size ? seen : { at: 0, mode: null };
    while (at < size) {
      const start = Math.max(0, at - 64), len = Math.min(size - start, 1 << 22), buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      mode = lastPermissionMode(buf.toString('utf8')) || mode;
      at = start + len;
    }
    modes.set(f, { at, mode });
    return mode;
  } finally { closeSync(fd); }
}

/** Read each monitored seat once per tick. A resumed Main pane can lack a herdr session ID. */
export async function readSeatContext(seats, agents, policy, processesOf, readTokens = contextTokens) {
  const readings = {};
  for (const seat of seats) {
    const notice = policy.noticeTokens?.[seat.label];
    if (!notice && !policy.contextTokens?.[seat.role]) continue;
    const agent = agents.find(a => a.label === seat.label);
    if (!agent?.agent) continue;
    try {
      let sid = agent.session;
      if (!sid && notice && agent.agent === 'codex') {
        const processes = await processesOf(agent.ref);
        const argv = processes.find(p => p.name === 'codex' && p.argv?.[1] === 'resume')?.argv || [];
        // A direct resume, or the factory launch with its -c option/value pairs before the session ID.
        let i = 2;
        while (argv[i] === '-c' || argv[i] === '--config') i += 2;
        if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(argv[i])) sid = argv[i];
      }
      const tokens = sid && readTokens(agent.agent, sid);
      if (tokens) readings[seat.label] = { sid, tokens };
    } catch { /* A missing pane or unreadable log can be retried on the next tick. */ }
  }
  return readings;
}

/** The recorded inbox message is also the receipt, including after acknowledgement or a server restart. */
export function contextNotices(readings, limits, messages) {
  const commands = [];
  for (const [to, limit] of Object.entries(limits || {})) {
    const reading = readings[to];
    if (!reading || reading.tokens < limit) continue;
    if (Object.values(messages).some(m => m.to === to && m.about?.contextNotice === reading.sid)) continue;
    commands.push({ kind: 'message', payload: { to, about: { contextNotice: reading.sid },
      text: `[software factory, automated, not Alex] Your last request used ${reading.tokens} input tokens (notice threshold ${limit}). Keep working: keep your handoff current as you go, and the session restarts itself from it (auto-handoff). Never stop work or ask Alex to restart you for this.` } });
  }
  return commands;
}

/** W-879: startup handoffs stay near 2-4k tokens (~16 KB). Docs changed in the last week whose name says handoff or pending, over that. Pure. */
export const HANDOFF_BYTES = 16384;
export const oversizedHandoffs = (files, now) => files
  .filter(f => /(handoff|pending)[\w-]*\.md$/.test(f.name) && !/-history\.md$/.test(f.name) && f.size > HANDOFF_BYTES && now - f.mtimeMs < 7 * 86400000)
  .sort((a, b) => b.size - a.size);

// W-1232: Claude's whole-subscription stops; a model's own limit (Sonnet, Opus, Fable), fast mode, spend caps and context aren't.
const QUOTA_STOP = /^(?:API Error: )?(?:You've hit your (?:session |usage |weekly |5-hour )?limit|(?:Claude )?usage limit reached)\b/i;
/** A Claude session log tail whose last main-thread assistant entry is a subscription quota stop: { at, text }, else null. Pure. */
export function quotaStop(tail) {
  const lines = String(tail).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"')) continue;
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e.type !== 'assistant' || e.isSidechain) continue;
    const text = (e.message?.content || []).map(c => c.text || '').join(' ').trim();
    return e.isApiErrorMessage && QUOTA_STOP.test(text) ? { at: e.timestamp || null, text: text.slice(0, 200) } : null;
  }
  return null;
}

/** Each Claude seat whose session's last turn ended on a quota stop within `withinMs`: [{ label, at, text }]. */
export function readQuotaStops(agents, { now = Date.now(), withinMs = 1800000, home } = {}) {
  const out = [];
  for (const a of agents) {
    if (a.agent !== 'claude' || !a.session) continue;
    try {
      const f = sessionFile('claude', a.session, home), stop = f && quotaStop(tailOf(f, 1 << 16));
      if (stop && now - Date.parse(stop.at) < withinMs) out.push({ label: a.label, ...stop });
    } catch { /* an unreadable log is read again next tick */ }
  }
  return out;
}
