// The one module that names agents (W-891): a seat's agent comes from config, and every rule that depends on it reads it here.
export const AGENTS = ['claude', 'codex'];
export const AGENT_NAME = { claude: 'Claude', codex: 'Codex' };

/** The stream a label belongs to: a supervisor label itself, or the stream whose sbx worker it is; null for anything else. */
const streamOf = (supervisors = {}, label) => Object.hasOwn(supervisors, label) ? label : Object.keys(supervisors).find(k => supervisors[k]?.worker === label) || null;

/** The agent a stream's worker runs (`routing.supervisors[stream].agent`, default claude). */
export const streamAgent = (supervisors = {}, label) => supervisors[streamOf(supervisors, label)]?.agent || 'claude';
export const isCodex = (supervisors, label) => streamAgent(supervisors, label) === 'codex';

/** The agent internal reviews run on (config.reviewAgent, default claude: W-556). */
export const reviewAgent = cfg => cfg?.reviewAgent || 'claude';

/** Whether a stream, or its worker, may take an internal review. A label that is no stream's (a trusted reviewer, a host job worker) isn't refused here. */
export const takesReview = (cfg, supervisors, label) => !streamOf(supervisors, label) || streamAgent(supervisors, label) === reviewAgent(cfg);

/**
 * Copy every agent choice from a fresh read of config.json onto the running config (W-891 item 2), so flipping a seat's
 * agent applies at the next tick with no restart. Only agent fields of seats the running config already knows change.
 * @returns labels whose agent changed
 */
export function refreshAgents(config, fresh) {
  const changed = [], set = (o, k, v, label) => { if ((o[k] ?? null) !== (v ?? null)) { if (v == null) delete o[k]; else o[k] = v; changed.push(label); } };
  for (const [label, s] of Object.entries(config.routing?.supervisors || {})) {
    const f = fresh.routing?.supervisors?.[label];
    if (f) { set(s, 'agent', f.agent, label); set(s, 'supervisorKind', f.supervisorKind, label); if (f.agentSince) s.agentSince = f.agentSince; }
  }
  for (const s of config.factory?.seats || []) { const f = (fresh.factory?.seats || []).find(x => x.label === s.label); if (f) set(s, 'kind', f.kind, s.label); }
  if (fresh.routing) { set(config, 'reviewAgent', fresh.reviewAgent, 'reviewAgent'); if (JSON.stringify(config.models) !== JSON.stringify(fresh.models)) { config.models = fresh.models; changed.push('models'); } }
  return [...new Set(changed)];
}

/** The provider a failover moves off (old failover events carry no `from`: they were Claude's) and the one it moves to. */
export const failoverWay = fo => { const from = fo?.from || 'claude'; return { from, to: from === 'claude' ? 'codex' : 'claude' }; };

/**
 * W-1232 (Alex 12-14): while one provider is failed over, every seat, stream, worker and internal review on it runs the other.
 * Applied to each fresh read of config.json (refreshAgents), never written to it. Pure; returns a copy.
 */
export function failedOver(cfg, failover) {
  if (!failover) return cfg;
  const c = structuredClone(cfg), at = failover.at || null, { from, to } = failoverWay(failover);
  for (const s of Object.values(c.routing?.supervisors || {})) {
    if ((s.agent || 'claude') === from) { s.agent = to; s.agentSince = at; }
    if ((s.supervisorKind || 'claude') === from) s.supervisorKind = to;
  }
  for (const s of c.factory?.seats || []) if (s.kind === from) s.kind = to;
  if (c.routing) c.reviewAgent = to;
  return c;
}

/**
 * W-1232: what usage-limit stops do. Not failed over: one provider stopped fails it over to the other, unless the other
 * is stopped too or its own fresh report says its limit is reached, which parks. A fallback provider's stop reverses
 * the failover only after a fresh successful response from the original provider since the switch (W-1260).
 * Parked: nothing until someone clears it. Pure: { from, why } | { park, why } | null.
 */
export function quotaDecision({ failover, quotaPark, stops = [], usage, recovered = [] }) {
  if (quotaPark || !stops.length) return null;
  const hit = new Set(stops.map(s => s.agent)), why = stops.map(x => `${x.label} (${x.agent}): "${x.text}" at ${x.at}`).join('; ');
  const active = failover && failoverWay(failover).to;
  if (active && !hit.has(active)) return null;
  if (hit.size > 1) return { park: true, why };
  const { from, to } = failoverWay({ from: [...hit][0] }), full = usage?.[to]?.limits?.find(l => l.reached && !l.stale);
  if (full) return { park: true, why: `${why}; ${to} reports ${full.reached} (${full.source})` };
  if (!failover) return { from, why };
  const response = recovered.find(r => r.agent === to && Date.parse(r.at) > Date.parse(failover.at));
  if (!response) return { park: true, why: `${why}; ${AGENT_NAME[to]} recovery is unverified` };
  return { from, why: `${why}; ${AGENT_NAME[to]} served a turn on ${response.label} at ${response.at}` };
}

// W-1023 (Alex 12-10): config.models names each agent's model and effort per seat, supervisor and worker: { model, effort, xhigh? }.
const pick = t => t ? { model: t.model || null, effort: t.effort || null } : { model: null, effort: null };

/** A seat's model and effort on the agent it runs: supervisors share models.supervisor, other seats models.seats[label]. */
export const seatTuning = (cfg, seat) => pick((seat.role === 'stream-supervisor' ? cfg?.models?.supervisor : cfg?.models?.seats?.[seat.label])?.[seat.kind]);

/** A worker's model and effort for a record: the record's own wins (a Claude alias only on Claude), xhigh takes the bigger model, else the default. */
export function workerTuning(cfg, agent, w = {}) {
  const t = cfg?.models?.worker?.[agent] || {};
  const model = (agent === 'claude' && w.model) || (w.effort === 'xhigh' && t.xhigh) || t.model || null;
  return { model, effort: w.effort || t.effort || null };
}

export const codexReviewTuning = (cfg, work) => workerTuning(cfg, 'codex', work.effort === 'xhigh' ? work : {});

/** W-1048: each `gh pr edit` waits at a managed permission prompt, so a worker batches PR title and body edits. */
// W-1288 (Alex 12-17): nobody sits at a worker's pane, so a native question stalls the job unseen.
export const QUESTION_RULE = 'Never ask an interactive question (Codex\'s question prompt, Claude\'s AskUserQuestion): nobody is at your pane. A decision you can\'t default from the brief goes on the factory as a progress note on your W-n that starts with Decision needed:, with the question, the options and your recommendation; then carry on with what it doesn\'t block, or stop. Your supervisor raises it as a factory question.';
export const PR_EDIT_RULE = 'PR title and description: put the attribution line in the body at gh pr create, and make at most one gh pr edit per round, at its end, with every title and body change in it. Never use gh api to edit a PR instead.';
