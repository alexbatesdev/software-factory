// Run from the job's worktree so the worker and its reviewer see the same scoped settings.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { restrictMcp, runReview } from './codex-review.mjs';
import { TUNING } from '../core/work.mjs';
import { streamAgent, workerTuning, failedOver, PR_EDIT_RULE, QUESTION_RULE } from '../core/agents.mjs';

/** The host job worker's launch: its agent is `routing.supervisors["sup: host"].agent` (default claude, Alex 12-09 M-8448), with no MCP servers and the record's effort. Claude also reaches ~/Code/plans, where its brief lives (Alex 12-09, W-1008). */
export function startArgs(agent, label, pane, { model = null, effort = null } = {}) {
  const tail = agent === 'codex'
    ? ['--no-daemon', ...restrictMcp([]), '-c', 'check_for_update_on_startup=false', ...(model ? ['-c', `model="${model}"`] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request']
    : ['--permission-mode', 'auto', '--strict-mcp-config', '--add-dir', join(homedir(), 'Code', 'plans'), '--append-system-prompt', `${QUESTION_RULE} ${PR_EDIT_RULE}`, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
  return ['agent', 'start', label, '--kind', agent, '--pane', pane, '--', ...tail];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, label, pane, effort] = process.argv.slice(2);
  if (!(mode === 'review' && !label) && !(mode === 'start' && label && pane && (!effort || TUNING.effort.includes(effort))))
    throw new Error('Expected start <worker-label> <pane> [effort], or review with the prompt on stdin');
  // W-1232: while Claude is failed over, the host stream launches Codex too; no answer from the factory means no failover.
  const failover = await fetch(`http://127.0.0.1:${process.env.FACTORY_PORT || 4848}/api/board`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()).then(b => b.failover || null, () => null);
  const config = failedOver(JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8')), failover);
  if (mode === 'review') { const t = workerTuning(config, 'codex'); process.exitCode = runReview([...(t.model ? ['-c', `model="${t.model}"`] : []), ...(t.effort ? ['-c', `model_reasoning_effort="${t.effort}"`] : [])]); }
  else {
    const agent = streamAgent(config.routing.supervisors, 'sup: host');
    const child = spawnSync('herdr', startArgs(agent, label, pane, workerTuning(config, agent, { effort })), { stdio: 'inherit' });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  }
}
