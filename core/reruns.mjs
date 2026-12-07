// DQ-332 a (Alex 12-07): a flake verdict on a PR still red names one CircleCI rerun; the factory follows that run. Pure.
import { sameSha } from './work.mjs';

/** Accepted CI findings whose named rerun has no result yet. */
export const rerunsDue = state => Object.values(state.work).flatMap(w => (w.findings || [])
  .filter(f => f.source?.type === 'ci' && f.rerun && !f.rerun.result).map(f => ({ work: w.id, finding: f.id, id: f.rerun.id, head: f.rerun.head })));

/**
 * The finding event for a rerun's result, or null while it runs. Red on the checks the finding named (any check when it
 * named none) reopens it; a run on another commit proves nothing, so it reopens too.
 * @param run {revision, jobs: Map(check → {status, tests}) | null} from sources/circleci.mjs readPipeline
 */
export function rerunVerdict(f, run) {
  const id = f.rerun.id, at = String(f.rerun.head).slice(0, 7);
  if (run.revision && !sameSha(run.revision, f.rerun.head))
    return { type: 'finding', findingId: f.id, status: 'open', rerunResult: 'other commit', note: `CircleCI rerun ${id} ran on ${run.revision.slice(0, 7)}, not ${at}, so it can't confirm the flake: fix it, or start one rerun at ${at} and settle again.` };
  if (!run.jobs) return null;
  const named = Object.keys(f.source.tests || {}), red = [...run.jobs].filter(([check, j]) => j.status === 'failed' && (!named.length || named.includes(check)));
  if (!red.length) return { type: 'finding', findingId: f.id, status: 'accepted', rerunResult: 'green', note: f.note };
  const tests = red.flatMap(([, j]) => j.tests || []), again = tests.filter(t => Object.values(f.source.tests || {}).flat().includes(t));
  return { type: 'finding', findingId: f.id, status: 'open', rerunResult: 'red',
    note: `CircleCI rerun ${id} at ${at} is red again (${red.map(([c]) => c).join(', ')}${again.length ? `; same test${again.length > 1 ? 's' : ''}: ${again.slice(0, 5).join(', ')}` : ''}): not a flake, fix it.` };
}
