// Decision precedence (Alex, 11-30, W-678): a product decision beats a TB answer, a newer TB answer beats an older one it
// contradicts, and an answer that may contradict an earlier decision is checked with Alex before it is recorded.
import { CHECKPOINTS } from './support.mjs';

const taskOf = w => String(w?.source?.key || '').match(/^tw-(\d+)$/)?.[1] || String(w?.links?.source || w?.links?.teamwork || '').match(/tasks\/(\d+)/)?.[1] || null;

/** The planning project a record belongs to: its Teamwork project, else a project slug its branch, PR or title names. */
export function projectOf(w, planning = []) {
  if (!w) return null;
  return planning.find(p => w.project?.id && p.readme?.teamworkTask === String(w.project.id))
    || planning.find(p => [w.links?.branch, w.links?.pr, w.title].some(t => t && String(t).includes(p.slug))) || null;
}

/**
 * Earlier decisions an answer to question `id` might contradict.
 * @param planning [{slug, readme, settled?: [{id, title, text}]}]; null when the planning repo hasn't been read yet;
 *   undefined when this factory reads no planning repo
 * @returns {tbs: [{id, title, choice, work}], decisions: [{id, title, project}], unchecked: string|null}
 */
export function priorDecisions(state, id, planning) {
  const q = state.questions[id], w = state.work[q?.work];
  const plan = planning ? projectOf(w, planning) : null;
  const sameProject = o => plan && projectOf(o, planning)?.slug === plan.slug;
  const related = o => o && w && (o.id === w.id || (w.links?.pr && o.links?.pr === w.links.pr) || sameProject(o));
  const tbs = Object.entries(state.questions)
    .filter(([k, o]) => k !== id && o.status === 'answered' && !o.answer?.supersededBy && !(o.checkpoint in CHECKPOINTS) && related(state.work[o.work]))
    .map(([k, o]) => ({ id: k, title: o.title, choice: o.answer?.choice || null, work: o.work }));
  // A decision that names this record's own Teamwork task or PR is about it; the rest of the project's log stays unlisted.
  const marks = [taskOf(w), w?.links?.pr].filter(Boolean);
  const settled = plan?.settled || [], named = settled.filter(d => marks.some(m => d.text.includes(m)));
  // One hop: a decision that names it may rest on another (D-044 carries D-043, which names neither).
  const refs = new Set(named.flatMap(d => (d.text.match(/^- refs:(.*)$/m)?.[1] || '').split(',').map(r => r.trim().replace(/^supersedes /, '')).filter(r => /^D-\d+$/.test(r))));
  const decisions = settled.filter(d => named.includes(d) || refs.has(d.id)).map(d => ({ id: d.id, title: d.title, project: plan.slug }));
  // A record outside every planning project has no product decisions to check; an unread planning repo is unknown, not none.
  const unchecked = planning === null ? "the planning repo hasn't been read yet, so the product decisions were not checked"
    : !plan ? null
    : !plan.settled ? `the planning read predates settled decisions, so ${plan.slug}'s decisions were not checked` : null;
  return { tbs, decisions, unchecked };
}
