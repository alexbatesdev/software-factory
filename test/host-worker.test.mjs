import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { PR_EDIT_RULE, QUESTION_RULE, streamAgent, workerTuning } from '../core/agents.mjs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test('a host job starts the agent config names for sup: host (Claude with ~/Code/plans added for its brief, W-1008, on the configured worker model, W-1023), and a fresh review starts read-only Codex, each with no enabled MCP servers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'spamton-host-worker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const echoArgs = 'console.log(JSON.stringify(process.argv.slice(2)))';
  writeFileSync(join(dir, 'herdr'), '#!/usr/bin/env node\n' + echoArgs, { mode: 0o700 });
  writeFileSync(join(dir, 'codex'), `#!/usr/bin/env node
if (process.argv.includes('list')) console.log('[{"name":"software-factory","enabled":true,"transport":{"type":"stdio"}},{"name":"new-server","enabled":true,"transport":{"type":"stdio"}}]');
else ${echoArgs}`, { mode: 0o700 });
  const run = args => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../bin/host-worker.mjs', import.meta.url)), ...args], {
    cwd: dir, env: { ...process.env, PATH: dir + ':' + process.env.PATH }, input: '', encoding: 'utf8',
  }));
  const launched = run(['start', 'job-1', 'pane-1', 'high']), review = run(['review']);
  const { startArgs } = await import('../bin/host-worker.mjs');
  const config = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  const claude = effort => startArgs('claude', 'job-1', 'pane-1', workerTuning(config, 'claude', { effort }));
  assert.deepEqual(claude('high'), ['agent', 'start', 'job-1', '--kind', 'claude', '--pane', 'pane-1', '--', '--permission-mode', 'auto', '--strict-mcp-config', '--add-dir', join(homedir(), 'Code', 'plans'), '--append-system-prompt', `${QUESTION_RULE} ${PR_EDIT_RULE}`, '--model', 'sonnet', '--effort', 'high']);
  assert.deepEqual(claude('xhigh').slice(-4), ['--model', 'opus', '--effort', 'xhigh'], 'only xhigh records get the bigger model (W-1023)');
  const cwd = process.cwd(), path = process.env.PATH;
  process.chdir(dir); process.env.PATH = dir + ':' + path;
  t.after(() => { process.chdir(cwd); process.env.PATH = path; });
  const agent = streamAgent(config.routing.supervisors, 'sup: host');
  assert.deepEqual(launched, startArgs(agent, 'job-1', 'pane-1', workerTuning(config, agent, { effort: 'high' })), 'the launch follows config');
  const start = startArgs('codex', 'job-1', 'pane-1', { model: 'gpt-6.2-sol', effort: 'high' });
  assert.deepEqual(start.slice(0, 7), ['agent', 'start', 'job-1', '--kind', 'codex', '--pane', 'pane-1']);
  assert.ok(start.includes('workspace-write') && start.includes('on-request') && start.includes('model_reasoning_effort="high"') && start.includes('model="gpt-6.2-sol"'));
  assert.ok(review.includes('model="gpt-6.2-sol"'), 'a Codex review runs on the worker Codex model');
  assert.ok(review.includes('exec') && review.includes('--ephemeral') && review.includes('read-only'));
  for (const args of [start, review]) {
    assert.ok(args.includes('mcp_servers.software-factory={enabled=false,command="/usr/bin/false"}') && args.includes('mcp_servers.new-server={enabled=false,command="/usr/bin/false"}'));
    assert.ok(args.includes('--disable') && args.includes('apps'));
  }
});

test('every worker hears the PR edit rule: the attribution line at gh pr create, one PR edit per round, no gh api way round (W-1048)', async () => {
  const { promptText } = await import('../bin/brief.mjs');
  const { startArgs } = await import('../bin/host-worker.mjs');
  assert.match(PR_EDIT_RULE, /attribution line in the body at gh pr create/);
  assert.match(PR_EDIT_RULE, /at most one gh pr edit per round, at its end/);
  assert.match(PR_EDIT_RULE, /Never use gh api to edit a PR/);
  assert.ok(promptText('/tmp/briefs/b.md', '/tmp/briefs/job-worktree.sh').endsWith(PR_EDIT_RULE), 'an sbx worker, in its brief prompt');
  assert.ok(promptText('/tmp/briefs/b.md', '/tmp/briefs/job-worktree.sh').includes(QUESTION_RULE), 'every sbx brief forbids native questions (W-1288)');
  assert.match(QUESTION_RULE, /Never ask an interactive question/);
  assert.match(QUESTION_RULE, /progress note on your W-n that starts with Decision needed:/);
  const a = startArgs('claude', 'job-1', 'pane-1');
  assert.equal(a[a.indexOf('--append-system-prompt') + 1], `${QUESTION_RULE} ${PR_EDIT_RULE}`, 'a host worker, in its system prompt, whoever writes its brief');
  assert.ok(![PR_EDIT_RULE, QUESTION_RULE].some(r => r.includes('"')), 'it is typed inside a double-quoted herdr prompt');
});
