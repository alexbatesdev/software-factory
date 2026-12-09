// Phase 3 (recalibration 12-07): every task as a replayable case, and dev logs per record and per project. Pure views
// over what the factory already folds; config.taskCases.enabled gates every surface that serves them.
import { escapes, timesEntered } from './work.mjs';

export const casesEnabled = config => !!config?.taskCases?.enabled;

const attemptsOf = (state, w, a) => timesEntered(a, 'started').map((at, i) => ({ at, m: state.manifests?.[`${w.id}/${a.id}/${i + 1}`] || null }));
const briefOf = m => m?.instructions?.find(i => i.name === 'brief') || null;

/** The planning project a record belongs to: a planning job's own slug, else the spec its runs were pinned to. */
export function projectOf(state, w) {
  const own = /^project:(.+)$/.exec(w.source?.key || '')?.[1];
  if (own) return own;
  for (const a of w.assignments || []) { const s = state.manifests?.[`${w.id}/${a.id}/1`]?.spec; if (s?.status === 'resolved') return s.slug; }
  return null;
}

/** One record as a replayable case: what each run started from, what came out, and every input that isn't known. */
export function caseOf(state, id) {
  const w = state.work[id];
  if (!w) return null;
  const missing = [];
  const runs = (w.assignments || []).map(a => {
    const attempts = attemptsOf(state, w, a).map(({ at, m }, i) => {
      const where = `${a.id} attempt ${i + 1}`;
      if (!m) { missing.push(`${where}: no manifest`); return { attempt: i + 1, startedAt: at, manifest: null }; }
      const b = briefOf(m);
      if (!b?.sha256) missing.push(`${where}: brief ${b?.unavailable || 'not recorded'}`);
      if (!m.startHead && a.kind !== 'implementation' && a.kind !== 'discovery') missing.push(`${where}: start head`);
      return { attempt: i + 1, startedAt: at, startHead: m.startHead || null, brief: b?.sha256 || null, config: m.config || null,
        factoryVersion: m.factoryVersion || null, harness: m.harness || null, spec: m.spec ? { status: m.spec.status, slug: m.spec.slug || null, commit: m.spec.commit || null, reqs: Object.keys(m.spec.reqs || {}) } : null,
        instructions: (m.instructions || []).filter(x => x.name !== 'brief').map(x => ({ name: x.name, sha256: x.sha256 })) };
    });
    return { id: a.id, kind: a.kind, owner: a.owner || null, status: a.status, queuedAt: a.at, finishedAt: a.status === 'done' ? a.history?.at(-1)?.at || null : null,
      doneHead: a.doneHead || null, attempts, usage: state.manifests?.[`usage:${w.id}/${a.id}`]?.byModel || null };
  });
  return {
    id: w.id, title: w.title, objective: w.objective || null, kind: w.kind, repo: w.repo || null, support: !!w.support,
    project: projectOf(state, w), pr: w.links?.pr || null, branch: w.links?.branch || null, criteria: w.criteria || [],
    runs,
    reviews: (w.reviews || []).map(r => ({ head: r.head || null, result: r.result, by: r.by, at: r.at, link: r.link || null, forAlex: !!r.forAlex })),
    findings: (w.findings || []).map(f => ({ id: f.id, text: f.text, severity: f.severity, source: f.source?.type || 'internal review', status: f.status, note: f.note, reviewHead: f.reviewHead })),
    escapes: escapes(w),
    reports: (w.reports || []).map(({ run, changed, proven, unverified, risk, head, at }) => ({ assignment: run?.assignment || null, changed, proven, unverified, risk, head, at })),
    outcome: { phase: w.phase, head: w.head || null },
    missing,
  };
}

/** Phase 4: how many records could be replayed today. A case is replayable when every run attempt has its manifest, brief and (past the first build) start head. */
export function replayable(state) {
  const cs = Object.keys(state.work).map(id => caseOf(state, id)).filter(c => c.runs.length);
  const gaps = {};
  for (const c of cs) for (const m of c.missing) { const k = m.replace(/^R\d+ attempt \d+: /, ''); gaps[k] = (gaps[k] || 0) + 1; }
  return { records: cs.length, replayable: cs.filter(c => !c.missing.length).length, gaps };
}

const line = (at, who, text) => ({ at, text: `- ${String(at).slice(0, 16).replace('T', ' ')}Z · ${who} · ${String(text).replace(/\s+/g, ' ').trim()}` });

function entries(state, w, prefix = '') {
  const out = (w.updates || []).map(u => line(u.at, `${prefix}${u.by}`, u.text));
  for (const [qid, q] of Object.entries(state.questions || {})) {
    if (q.work !== w.id) continue;
    out.push(line(q.at, `${prefix}${q.from || 'factory'}`, `Asked ${qid}: ${q.title}`));
    if (q.answer?.at) out.push(line(q.answer.at, `${prefix}${q.answer.by}`, `Answered ${qid}: ${q.answer.choice || ''}${q.answer.note ? ` (${q.answer.note})` : ''}`));
  }
  return out;
}

const render = (title, items) => [`# ${title}`, '', ...(items.length ? items.sort((a, b) => a.at.localeCompare(b.at)).map(x => x.text) : ['No entries yet.']), ''].join('\n');

/** A record's dev log: its notes and questions in time order, as markdown. */
export function devLog(state, id) {
  const w = state.work[id];
  return w ? render(`Dev log: ${w.id} ${w.title}`, entries(state, w)) : null;
}

/** A project's dev log: every record in it, interleaved in time order and tagged with its id. Null when nothing is in it. */
export function projectLog(state, slug) {
  const ws = Object.values(state.work).filter(w => projectOf(state, w) === slug);
  return ws.length ? render(`Dev log: project ${slug}`, ws.flatMap(w => entries(state, w, `${w.id} · `))) : null;
}
