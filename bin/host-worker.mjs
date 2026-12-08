// Run from the job's worktree so the worker and its reviewer see the same scoped settings.
import { spawnSync } from 'node:child_process';
import { restrictMcp, runReview } from './codex-review.mjs';
import { TUNING } from '../core/work.mjs';

const [mode, label, pane, effort] = process.argv.slice(2);
if (!(mode === 'review' && !label) && !(mode === 'start' && label && pane && (!effort || TUNING.effort.includes(effort))))
  throw new Error('Expected start <worker-label> <pane> [effort], or review with the prompt on stdin');

if (mode === 'review') {
  process.exitCode = runReview();
} else {
  const options = [...restrictMcp([]), '-c', 'check_for_update_on_startup=false'];
  if (effort) options.push('-c', `model_reasoning_effort="${effort}"`);
  const child = spawnSync('herdr', ['agent', 'start', label, '--kind', 'codex', '--pane', pane, '--',
    '--no-daemon', ...options, '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'], { stdio: 'inherit' });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}
