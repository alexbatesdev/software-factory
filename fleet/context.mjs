// W-879: how full a seat's context is now: the last request's input tokens (cache included), never the session's total.
import { openSync, readSync, closeSync, fstatSync, readdirSync, existsSync, readFileSync } from 'node:fs';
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

const QUOTA_STOP = /^(?:API Error: )?(?:You've hit your (?:session |usage |weekly |5-hour )?limit|(?:Claude )?usage limit reached)\b/i;
const INDIVIDUAL_WEEKLY_STOP = /^You['’]ve hit your individual spend limit · (?:run \/usage-credits to ask your admin for a higher limit · )?your weekly limit resets\s+\S/i;
function lastQuotaEntry(tail, marker, matches) {
  const lines = String(tail).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(marker)) continue;
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    if (matches(e)) return e;
  }
  return null;
}
const lastClaudeAssistant = tail => lastQuotaEntry(tail, '"assistant"', e => e.type === 'assistant' && !e.isSidechain);
const lastCodexTask = tail => lastQuotaEntry(tail, '"task_complete"', e => e.payload?.type === 'task_complete');

function claudeStop(entry) {
  if (!entry?.isApiErrorMessage) return null;
  const text = (entry.message?.content || []).map(c => c.text || '').join(' ').trim();
  const stopped = QUOTA_STOP.test(text) || (entry.error === 'rate_limit' && INDIVIDUAL_WEEKLY_STOP.test(text));
  return stopped ? { at: entry.timestamp || null, text: text.slice(0, 200) } : null;
}

// W-1232: Codex classifies its own errors; only usage_limit_exceeded is a stop (cyber_policy, auth and transport errors aren't).
function codexStop(entry) {
  const err = entry?.payload.error;
  return err?.codex_error_info === 'usage_limit_exceeded' ? { at: entry.timestamp || null, text: String(err.message || '').slice(0, 200) } : null;
}

export const quotaStop = tail => claudeStop(lastClaudeAssistant(tail));
export const codexQuotaStop = tail => codexStop(lastCodexTask(tail));

// A real provider response proves it served a turn. Synthetic messages, transport errors, and empty completions do not.
function providerResponded(agent, entry) {
  if (agent === 'codex') return !entry.payload.error && !!entry.payload.last_agent_message?.trim();
  const { model, usage } = entry.message || {};
  return !entry.isApiErrorMessage && !entry.error && !!model && model !== '<synthetic>' && usage?.output_tokens > 0;
}

/** Recent usage-limit stops and successful responses from the supplied factory host seats. */
export function readQuotaEvidence(agents, { now = Date.now(), withinMs = 1800000, home } = {}) {
  const stops = [], recovered = [];
  for (const a of agents) {
    if (!['claude', 'codex'].includes(a.agent) || !a.session) continue;
    try {
      const f = sessionFile(a.agent, a.session, home);
      if (!f) continue;
      const tail = tailOf(f, 1 << 16), codex = a.agent === 'codex';
      const entry = codex ? lastCodexTask(tail) : lastClaudeAssistant(tail);
      const age = now - Date.parse(entry?.timestamp);
      if (!(age >= 0 && age < withinMs)) continue;
      const proof = { label: a.label, agent: a.agent, at: entry.timestamp };
      const stop = codex ? codexStop(entry) : claudeStop(entry);
      if (stop) stops.push({ ...proof, text: stop.text });
      else if (providerResponded(a.agent, entry)) recovered.push(proof);
    } catch { /* an unreadable log is read again next tick */ }
  }
  return { stops, recovered };
}

const iso = t => t == null || t === '' ? null : new Date(typeof t === 'number' || /^\d+$/.test(t) ? Number(t) * 1000 : t).toISOString();

/** The last usage report in a Codex session tail: { at, limit, windows: [{ usedPercent, windowMinutes, resetsAt }], reached }, else null. Pure. */
export function codexUsage(tail) {
  const lines = String(tail).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    const r = e.payload?.rate_limits;
    if (!r) continue;
    return { at: e.timestamp || null, limit: r.limit_id || null, reached: r.rate_limit_reached_type || null,
      windows: [r.primary, r.secondary].filter(Boolean).map(w => ({ usedPercent: w.used_percent, windowMinutes: w.window_minutes, resetsAt: iso(w.resets_at) })) };
  }
  return null;
}

/** Claude's status-line rate_limits as the status line saved them ({ at, rate_limits }): the same shape as codexUsage, else null. Pure. */
export function claudeUsage(saved) {
  const r = saved?.rate_limits;
  if (!r) return null;
  const windows = [['five_hour', 300], ['seven_day', 10080]].filter(([k]) => r[k]).map(([k, m]) => ({ usedPercent: r[k].used_percentage ?? null, windowMinutes: m, resetsAt: iso(r[k].resets_at) }));
  return windows.length ? { at: saved.at ? iso(saved.at) : null, limit: 'claude', reached: null, windows } : null;
}

// W-1232: one ChatGPT login serves host and sandbox Codex (12-14: both read 6% of one 7-day window, resets 1s apart); one Claude login serves the host.
export const USAGE_POOLS = {
  codex: 'ChatGPT login: host Codex seats and sandbox Codex workers (sbx proxy OAuth)',
  claude: 'Claude login on this Mac (sandbox Claude uses the sbx proxy Anthropic OAuth; not measured)',
};

/** Each pool's freshest usage per limit, with age and staleness; a pool with no reading says why. Pure. */
export function usageView(readings, { now = Date.now(), staleMs = 1800000 } = {}) {
  const out = {};
  for (const [pool, scope] of Object.entries(USAGE_POOLS)) {
    const best = {};
    for (const r of readings.filter(x => x.pool === pool && x.at)) if (!best[r.limit] || r.at > best[r.limit].at) best[r.limit] = r;
    const limits = Object.values(best).map(({ pool: _, ...r }) => ({ ...r, ageMin: Math.round((now - Date.parse(r.at)) / 60000), stale: now - Date.parse(r.at) > staleMs }));
    out[pool] = { scope, limits, ...!limits.length && { unknown: pool === 'claude' ? 'no status-line reading saved yet' : 'no host Codex seat has reported usage' } };
  }
  return out;
}

/** Every pool's usage from the host Codex seats' session logs and Claude's saved status-line reading. */
export function readQuotaUsage(agents, { now = Date.now(), home, claudeFile } = {}) {
  const readings = [];
  for (const a of agents) {
    if (a.agent !== 'codex' || !a.session) continue;
    try { const f = sessionFile('codex', a.session, home), u = f && codexUsage(tailOf(f, 1 << 19)); if (u) readings.push({ pool: 'codex', source: `${a.label} session log`, ...u }); } catch { /* read again next tick */ }
  }
  try { const u = claudeFile && claudeUsage(JSON.parse(readFileSync(claudeFile, 'utf8'))); if (u) readings.push({ pool: 'claude', source: 'Claude status line', ...u }); } catch { /* none saved yet */ }
  return usageView(readings, { now });
}
