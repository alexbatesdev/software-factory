import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRecycles, toollessWorkers } from '../core/recycle.mjs';
import { autoDispatchPlan } from '../core/dispatch.mjs';

const S = 'sup: s', unit = status => ({ id: 'u', supervisor: { label: S, status: 'idle' }, worker: { label: 'sbx: s', status, sandbox: 'box-1' } });
const busy = { 'W-1': { id: 'W-1', stream: S, assignments: [{ id: 'R1', kind: 'implementation', status: 'started' }] } };
const free = { 'W-1': { id: 'W-1', stream: S, assignments: [{ id: 'R1', kind: 'implementation', status: 'done' }, { id: 'R2', kind: 'fixes', status: 'queued' }] } };

test('a worker over the threshold drains its stream, and cycles only between tasks', () => {
  assert.deepEqual(planRecycles({ units: [unit('idle')], health: { u: { diskPct: 0.7 } }, works: free, supervisors: [S] }).drain.size, 0, 'under 75% nothing happens');
  const mid = planRecycles({ units: [unit('working')], health: { u: { diskPct: 0.95 } }, works: busy, supervisors: [S] });
  assert.match(mid.drain.get(S), /95%/);
  assert.deepEqual(mid.due, [], 'a running job finishes first');
  assert.deepEqual(planRecycles({ units: [unit('idle')], health: { u: { diskPct: 0.95 } }, works: free, supervisors: [S] }).due.map(d => d.unit), ['u'], 'queued work waits for the cycle');
});

test('a disk-full stream whose only job is parked is between tasks, so its worker cycles (W-538)', () => {
  const parked = { 'W-1': { id: 'W-1', stream: S, assignments: [{ id: 'R16', kind: 'fixes', status: 'blocked', waitingOn: 'TB-252' }] } };
  assert.deepEqual(planRecycles({ units: [unit('idle')], health: { u: { diskPct: 0.92 } }, works: parked, supervisors: [S] }).due.map(d => d.unit), ['u']);
  const stuck = { 'W-1': { id: 'W-1', stream: S, assignments: [{ id: 'R16', kind: 'fixes', status: 'blocked' }] } };
  assert.deepEqual(planRecycles({ units: [unit('idle')], health: { u: { diskPct: 0.92 } }, works: stuck, supervisors: [S] }).due, [], 'a block with no handoff still holds it');
});

test('a recycle blocked by work that must be kept stops draining its stream below the hard stop, and still retries between jobs (W-1366: stream-2 at 79%)', () => {
  const plan = (diskPct, extra = {}) => planRecycles({ units: [unit('idle')], health: { u: { diskPct, ...extra } }, works: free, supervisors: [S], blocked: new Set([S]) });
  const p = plan(0.79);
  assert.equal(p.drain.has(S), false, 'the stream takes work while the kept work waits');
  assert.deepEqual(p.due.map(d => d.unit), ['u'], 'the preflight runs again at the next gap');
  assert.match(plan(0.91).drain.get(S), /91%/, 'past the hard stop it drains again');
  assert.equal(plan(0.79, { depsStale: ['/w/a'] }).drain.has(S), true, 'stale node_modules still drains: specs cannot run');
  assert.equal(planRecycles({ units: [unit('idle')], health: { u: { diskPct: 0.79 } }, works: free, supervisors: [S] }).drain.has(S), true, 'unblocked, it drains as before');
});

test('a cycle under way, or one that failed, keeps the stream drained', () => {
  const p = planRecycles({ units: [unit('idle')], health: {}, works: free, recycling: { u: { step: 'removing', failed: 'sbx rm exited 1' } }, supervisors: [S] });
  assert.match(p.drain.get(S), /recycle failed: sbx rm exited 1/);
  assert.deepEqual(p.due, []);
});

test('auto-dispatch sends nothing to a draining stream', () => {
  const cfg = { supervisors: { [S]: { worker: 'sbx: s' }, 'sup: t': { worker: 'sbx: t' } }, exclude: [] };
  const w = { id: 'W-9', title: 'x', phase: 'ready', priority: 3, owner: S, stream: S, streamPin: { by: 't' }, openQuestions: 0, openDeps: [], externalDeps: [], requests: [], assignments: [], links: {} };
  const [p] = autoDispatchPlan([w], { ...cfg, drain: new Map([[S, 'sbx: s disk at 95%']]) });
  assert.equal(p.action, null);
  assert.match(p.reason, /disk at 95%/);
});

test('the sbx adapter reads disk use and finds work that would die with the sandbox', async () => {
  const { parseDf, parsePreflight } = await import('../hosts/sbx.mjs');
  assert.equal(parseDf('Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 20511312 18320000 1100000 95% /'), 0.95);
  const p = parsePreflight('/a\t0\tok\t1\n/b\t3\tok\t1\n/c\t0\tunpushed\t1\n/d\t0\tunpushed\t9\n/e\t0\treplaced\t6\n/f\t0\treplaced\t0\n');
  assert.deepEqual(p.map(x => [x.path, x.blocking]), [['/b', true], ['/c', true], ['/d', false], ['/e', false], ['/f', true]]);
});

test('the sbx preflight names an unpushed HEAD and its remote, and the host settles one GitHub still holds (W-542, W-543)', async () => {
  const { PREFLIGHT, parsePreflight, settleOnGitHub } = await import('../hosts/sbx.mjs');
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/spamton-preflight-`), sh = c => execFileSync('bash', ['-c', c], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  sh(`git init -q --bare -b main origin.git
    git clone -q origin.git repo 2>/dev/null && cd repo && git commit -q --allow-empty -m base && git push -q origin main
    git checkout -q -b gone && git commit -q --allow-empty -m feature && git push -q origin gone && git push -q origin :gone
    git checkout -q main && git worktree add -q ../wt gone && echo probe > ../wt/spamton-no.txt && echo x > ../wt/probe_spec.rb`);
  writeFileSync(`${dir}/pf.sh`, PREFLIGHT);
  const rows = parsePreflight(sh(`WORKSPACE_DIR=${dir}/repo bash pf.sh`)).filter(r => r.path.endsWith('/wt'));
  const head = sh('git -C wt rev-parse HEAD').trim();
  assert.deepEqual(rows.map(r => [r.problem.replace(/ \(.*/, ''), r.blocking, r.head, r.url?.endsWith('/origin.git')]), [['1 untracked file(s)', false, undefined, undefined], ["commits GitHub doesn't have", true, head, true]]);
  // The check runs on the host: a sandbox at 100% disk can't write even a scratch repo.
  const asked = [];
  const held = await settleOnGitHub(rows, async (url, sha) => (asked.push(sha), true));
  assert.deepEqual([held.map(r => r.problem), asked], [['1 untracked file(s)'], [head]]);
  assert.equal((await settleOnGitHub(rows, async () => false)).filter(r => r.blocking).length, 1, 'a commit GitHub lacks still blocks');
  const offline = (await settleOnGitHub(rows, async () => { throw new Error('gh down'); })).filter(r => r.blocking);
  assert.deepEqual(offline.map(r => [r.problem, r.unknown]), [["GitHub couldn't be asked whether it has these commits", true]], 'no answer is no proof either way (W-549)');
});

test('a sandbox that cannot reach GitHub reports its push state unknown, not unpushed (W-549)', async () => {
  const { PREFLIGHT, parsePreflight } = await import('../hosts/sbx.mjs');
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/spamton-preflight-`), sh = c => execFileSync('bash', ['-c', c], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  sh(`git init -q --bare -b main origin.git
    git clone -q origin.git repo 2>/dev/null && cd repo && git commit -q --allow-empty -m base && git push -q origin main
    git checkout -q -b feat && git commit -q --allow-empty -m feature && git checkout -q main && git worktree add -q ../wt feat
    git remote set-url origin ${dir}/missing.git`);
  writeFileSync(`${dir}/pf.sh`, PREFLIGHT);
  const rows = parsePreflight(sh(`WORKSPACE_DIR=${dir}/repo bash pf.sh`)).filter(r => r.path.endsWith('/wt'));
  assert.deepEqual(rows.map(r => [r.problem, r.blocking, r.unknown]), [["GitHub couldn't be asked whether it has these commits", true, true]]);
});

test('a recycle block is told again when what blocks it changes, even at the same count (W-543)', async () => {
  const { blockKey } = await import('../core/recycle.mjs');
  const a = [{ path: '/x', problem: 'p' }], b = [{ path: '/y', problem: 'p' }];
  assert.notEqual(blockKey('box', a), blockKey('box', b));
  assert.equal(blockKey('box', a), blockKey('box', [...a]));
});

test('only configured streams are ever drained or recycled (Mutation is Alex own)', () => {
  const mut = { id: 'm', supervisor: { label: 'sup: mutation-tester', status: 'idle' }, worker: { label: 'sbx: mutation-tester', status: 'idle', sandbox: 'box-m' } };
  const p = planRecycles({ units: [mut], health: { m: { diskPct: 0.99 } }, works: {}, supervisors: [S] });
  assert.deepEqual([p.drain.size, p.due.length], [0, 0]);
});

// A plugin state dir holding one mapping, as the sbx plugin writes it.
async function pluginState(paneId, sandboxName) {
  const { mkdtempSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { PLUGIN } = await import('../hosts/sbx.mjs');
  const { savePaneEntry } = await import(join(PLUGIN, 'src', 'state.mjs'));
  const dir = mkdtempSync(join(tmpdir(), 'sf-sbx-'));
  savePaneEntry(dir, paneId, { sandboxName, workspaceId: paneId.split(':')[0], agentKind: 'claude-code', sbxAgent: 'claude', localPath: '/x', workdir: '/x', workspaceMode: 'clone', lifecycleState: 'ready', bridgePid: null });
  return dir;
}

test("a recycled sandbox's agent starts the way the sbx plugin starts it, so herdr can see whether it is working", async () => {
  const { bridgeLine } = await import('../hosts/sbx.mjs');
  const line = await bridgeLine({ ref: 'w9:p3' }, await pluginState('w9:p3', 'box-1'));
  assert.match(line, /HERDR_AGENT='?claude'?\s/);
  assert.match(line, /bridge\.mjs'? '?start'? /);
});

test('a sandbox whose pane is gone (herdr restarted) moves to a new pane, and only when its old pane really is gone', async () => {
  const { adoptSandbox, bridgeLine, sandboxOf } = await import('../hosts/sbx.mjs');
  const dir = await pluginState('w9:p3', 'box-1');
  await assert.rejects(adoptSandbox('box-1', 'w2:p1', 'w2', { stateDir: dir, livePanes: ['w9:p3'] }), /still holds box-1/);
  await adoptSandbox('box-1', 'w2:p1', 'w2', { stateDir: dir, livePanes: [] });
  assert.equal(await sandboxOf('w2:p1', dir), 'box-1');
  assert.equal(await sandboxOf('w9:p3', dir), null);
  assert.match(await bridgeLine({ ref: 'w2:p1' }, dir), /--pane-id'? '?w2:p1/);
});

test("a recreated sandbox gets back Alex's comment hook without losing its other settings or doubling the hook", async () => {
  const { withBaseline, ROBOT_HOOK } = await import('../hosts/sbx.mjs');
  const bare = { themeId: 1, permissions: { defaultMode: 'bypassPermissions' } };
  const once = withBaseline(bare);
  assert.equal(once.themeId, 1);
  assert.deepEqual([once.promptSuggestionEnabled, once.feedbackDrafts, once.awaySummaryEnabled], [false, 'off', false]);
  assert.equal(once.hooks.PreToolUse.filter(h => h.hooks.some(x => x.command === ROBOT_HOOK.hooks[0].command)).length, 1);
  assert.deepEqual(withBaseline(once), once, 'applying it twice changes nothing');
});

test("a sandbox's baseline turns off Alex's claude.ai connectors and denies Teamwork, keeping its own denies (W-722: a worker commented on a customer task as Alex)", async () => {
  const { withBaseline } = await import('../hosts/sbx.mjs');
  const s = withBaseline({ env: { FOO: '1' }, permissions: { defaultMode: 'bypassPermissions', deny: ['Bash(rm -rf:*)'] } });
  assert.deepEqual(s.env, { FOO: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  assert.equal(s.permissions.defaultMode, 'bypassPermissions');
  assert.deepEqual(s.permissions.deny, ['Bash(rm -rf:*)', 'mcp__claude_ai_Teamwork']);
  assert.deepEqual(withBaseline(s), s);
});

test('a worker pane whose agent has gone (no claude in the sandbox) is relaunched, mid-job once a second reading agrees (W-240, W-718)', () => {
  const base = { units: [unit(undefined)], works: busy, supervisors: [S], restartStale: true };
  // W-718: one reading that missed the agent restarted sbx: stream-1 mid-review; a real exit stays gone at the next reading.
  assert.deepEqual(planRecycles({ ...base, health: { u: { diskPct: 0.4, agentSince: null } } }).due, [], 'mid-job, one reading is not enough');
  assert.deepEqual(planRecycles({ ...base, goneTwice: new Set(['u']), health: { u: { diskPct: 0.4, agentSince: null } } }).due.map(d => [d.unit, d.restart]), [['u', true]]);
  assert.deepEqual(planRecycles({ ...base, units: [unit('working')], goneTwice: new Set(['u']), health: { u: { diskPct: 0.4, agentSince: null } } }).due, [], 'herdr shows it working');
  assert.deepEqual(planRecycles({ ...base, works: free, health: { u: { diskPct: 0.4, agentSince: null } } }).due.map(d => d.unit), ['u'], 'between jobs, one reading restarts it');
  assert.deepEqual(planRecycles({ ...base, health: {} }).due, [], 'no reading, no action');
  assert.deepEqual(planRecycles({ ...base, restartStale: false, health: { u: { diskPct: 0.4, agentSince: null } } }).due, [], 'off with restarts');
});

test('a worker whose session finished a job restarts fresh at the boundary, after a quiet spell, and only when switched on', () => {
  const t = Date.parse('2026-11-06T18:00:00Z'), iso = ms => new Date(ms).toISOString();
  const works = { 'W-1': { id: 'W-1', stream: S, updates: [{ at: iso(t - 600000), by: 'sbx: s' }], assignments: [{ id: 'R1', kind: 'implementation', status: 'done', history: [{ status: 'done', at: iso(t - 600000) }] }] } };
  const base = { units: [unit('idle')], health: {}, works, supervisors: [S], now: t, restartStale: true };
  assert.deepEqual(planRecycles({ ...base, sessions: { u: t - 3600000 } }).due.map(d => [d.unit, d.restart]), [['u', true]]);
  assert.deepEqual(planRecycles({ ...base, sessions: { u: t - 300000 } }).due, [], 'a session started after the last job is fresh');
  const parkedJob = { 'W-2': { id: 'W-2', stream: S, assignments: [{ id: 'R1', kind: 'implementation', status: 'blocked', waitingOn: 'TB-9' }] } };
  assert.equal(planRecycles({ ...base, works: { ...works, ...parkedJob }, sessions: { u: t - 3600000 } }).due.length, 1, 'a parked job does not hold the worker');
  assert.deepEqual(planRecycles({ ...base, restartStale: false, sessions: { u: t - 3600000 } }).due, [], 'off by default');
  assert.deepEqual(planRecycles({ ...base, units: [unit('working')], sessions: { u: t - 3600000 } }).due, [], 'never while the worker is working');
  const fresh = { 'W-1': { ...works['W-1'], updates: [{ at: iso(t - 60000), by: S }] } };
  assert.deepEqual(planRecycles({ ...base, works: fresh, sessions: { u: t - 3600000 } }).due, [], 'not while the supervisor may be briefing');
});

test("a worker whose session finished a job takes no new job until it restarts fresh, with no idle timer between (W-879)", () => {
  const t = Date.parse('2026-12-07T23:00:00Z'), iso = ms => new Date(ms).toISOString();
  const works = { 'W-1': { id: 'W-1', stream: S, updates: [{ at: iso(t - 30000), by: S }], assignments: [{ id: 'R1', kind: 'implementation', status: 'done', history: [{ status: 'started', at: iso(t - 30000) }] }] },
    'W-2': { id: 'W-2', title: 'next', phase: 'ready', priority: 3, stream: null, owner: null, assignments: [], requests: [], links: {}, openDeps: [], externalDeps: [] } };
  const base = { units: [unit('idle')], health: {}, works, supervisors: [S], now: t, restartStale: true };
  const stale = planRecycles({ ...base, sessions: { u: t - 3600000 } });
  assert.match(stale.drain.get(S), /fresh session first/, '30 s after the job, before any quiet spell');
  assert.equal(planRecycles({ ...base, sessions: { u: t - 10000 } }).drain.size, 0, 'a session started after the job is fresh');
  assert.equal(planRecycles({ ...base, restartStale: false, sessions: { u: t - 3600000 } }).drain.size, 0, 'off with restartStale');
  const supOnly = { 'W-1': { ...works['W-1'], assignments: [] } };
  assert.equal(planRecycles({ ...base, works: supOnly, sessions: { u: t - 3600000 } }).drain.size, 0, 'a supervisor note alone is not a finished job');
});

test("a worker's health reading carries its disk use and when its agent session started", async () => {
  const { parseHealth } = await import('../hosts/sbx.mjs');
  const out = 'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 20466256 7206360 12194936 38% /\n--\n  85676\n';
  assert.deepEqual(parseHealth(out, 100000000), { diskPct: 0.38, agentSince: 100000000 - 85676000, depsStale: [] });
  assert.deepEqual(parseHealth(out.replace('  85676\n', ''), 1), { diskPct: 0.38, agentSince: null, depsStale: [] }, 'no agent running');
});

test('W-834: a worker whose worktree links a shared node_modules from another lockfile is recycled between jobs', async () => {
  const { parseHealth } = await import('../hosts/sbx.mjs');
  const out = 'overlay 20466256 7206360 12194936 38% /\n--\n   1752\nstale-deps /home/agent/worktrees/w-753-r3\n';
  const h = parseHealth(out, 100000000);
  assert.deepEqual([h.agentSince, h.depsStale], [100000000 - 1752000, ['/home/agent/worktrees/w-753-r3']]);
  const idle = planRecycles({ units: [unit('idle')], health: { u: h }, works: free, supervisors: [S] });
  assert.deepEqual(idle.due.map(d => d.unit), ['u']);
  assert.match(idle.due[0].why, /shared node_modules is behind the lockfile of \/home\/agent\/worktrees\/w-753-r3/);
  assert.match(idle.drain.get(S), /node_modules/, 'it takes no new work meanwhile');
  const mid = planRecycles({ units: [unit('working')], health: { u: h }, works: busy, supervisors: [S] });
  assert.deepEqual([mid.due, mid.stop.size], [[], 0], 'a running job finishes first, and is never stopped for it');
});

test("W-834: the shared install counts as stale against main's lockfile even with no worktree linking it", async () => {
  const { healthCmd, parseHealth } = await import('../hosts/sbx.mjs');
  assert.match(healthCmd(), /git show refs\/factory\/main:pnpm-lock.yaml \| cmp -s - node_modules\/.pnpm\/lock.yaml/);
  const h = parseHealth("overlay 1 1 1 72% /\n--\nstale-deps /repo (main's lockfile)\n", 1);
  assert.deepEqual([h.agentSince, h.depsStale], [null, ["/repo (main's lockfile)"]]);
  assert.deepEqual(planRecycles({ units: [unit('idle')], health: { u: h }, works: free, supervisors: [S] }).due.map(d => d.unit), ['u']);
});

test("the sandbox baseline marks Claude's auto-mode default offer as seen, keeping the rest of its state (W-198)", async () => {
  const { withSeenNudge } = await import('../hosts/sbx.mjs');
  assert.deepEqual(withSeenNudge({ numStartups: 4, hasSeenAutoDefaultNudge: false }), { numStartups: 4, hasSeenAutoDefaultNudge: true });
  assert.deepEqual(withSeenNudge({}), { hasSeenAutoDefaultNudge: true });
});

test("an exit held by Claude's background-work dialog picks the option that exits (W-239, Alex TB-158 a)", async () => {
  const { exitChoice } = await import('../hosts/sbx.mjs');
  const screen = 'Background work is running\n  1. Exit and stop tasks\n❯ 2. Stay\n';
  assert.equal(exitChoice(screen), '1');
  assert.equal(exitChoice(screen.replace('1. Exit', '3. Exit')), '3', 'the number shown, not a guess');
  assert.equal(exitChoice('Do you want to proceed?\n 1. Yes\n 2. No'), null, 'any other dialog is left alone');
});

test("W-824: sandbox health measures the interactive agent despite detached predecessors", async () => {
  const { execFileSync } = await import('node:child_process');
  const { healthCmd, parseHealth } = await import('../hosts/sbx.mjs');
  const probe = (agent, rows) => {
    const command = `ps() { [ "$2" = "$PROBE_AGENT" ] && printf '%s\\n' "$PROBE_PROCESSES"; }
git() { return 1; }
${healthCmd(agent)}`;
    const output = execFileSync('sh', ['-c', command], {
      encoding: 'utf8', env: { ...process.env, WORKSPACE_DIR: '/', PROBE_AGENT: agent ?? 'claude', PROBE_PROCESSES: rows },
    });
    return parseHealth(output, 100000000).agentSince;
  };
  const detached = '? Ssl 30141\n? Ssl 29771';
  assert.equal(probe('codex', `${detached}\npts/0 Ssl+ 41\npts/2 Z 200`), 100000000 - 41000);
  assert.equal(probe('codex', detached), null);
  assert.equal(probe(undefined, 'pts/0 Sl+ 0'), 100000000);
});

test("Codex's board server block is written once, with the sandbox's headers, keeping the rest of its config", async () => {
  const { withBoardMcpToml } = await import('../hosts/sbx.mjs');
  const mine = { url: 'http://host.docker.internal:4849/mcp', headers: { 'x-sandbox': 'box', 'x-sandbox-token': 'tok' } };
  const cur = 'model = "gpt"\n\n[mcp_servers.software-factory]\nurl = "http://old/mcp"\n\n[mcp_servers.software-factory.http_headers]\n"x-sandbox" = "old"\n\n[mcp_servers.other]\ncommand = "x"\n';
  const once = withBoardMcpToml(cur, mine);
  assert.equal((once.match(/^\[mcp_servers\.software-factory/gm) || []).length, 1);
  assert.match(once, /url = "http:\/\/host\.docker\.internal:4849\/mcp"\nhttp_headers = \{ "x-sandbox" = "box", "x-sandbox-token" = "tok" \}/);
  assert.match(once, /model = "gpt"/); assert.match(once, /\[mcp_servers\.other\]\ncommand = "x"/);
  assert.doesNotMatch(once, /old/);
  assert.equal(withBoardMcpToml(once, mine), once, 'applying it twice changes nothing');
  assert.match(withBoardMcpToml('', mine), /^\[mcp_servers\.software-factory\]/);
});

test("a codex sandbox's baseline is its AGENTS.md (standards plus the 🤖 rule), its board server and the review prompt; nothing of Claude's", async () => {
  const { restoreBaseline } = await import('../hosts/sbx.mjs');
  const wrote = {};
  const gems = [], loaded = [];
  await restoreBaseline('box', 'codex', { put: async (p, t) => { wrote[p] = t; }, read: async () => '', secret: 's', secrets: async sb => gems.push(sb), mcpLoad: async (name, sb) => loaded.push([name, sb]), tools: async () => {}, standing: async () => {} });
  assert.deepEqual(gems, ['box'], 'the private-gem credentials go in with the baseline, so bundle install works after a recreate');
  assert.deepEqual(loaded, [['sentry', 'box']], 'Codex reads Sentry through the sandbox gateway (W-306); Claude has the claude.ai connector');
  assert.deepEqual(Object.keys(wrote).filter(p => p.includes('.claude')), []);
  assert.match(wrote['/home/agent/.codex/AGENTS.md'], /^# Team standards/);
  assert.match(wrote['/home/agent/.codex/AGENTS.md'], /line '🤖' alone at the start and a line '🤖' alone at the end/);
  assert.match(wrote['/home/agent/.codex/config.toml'], /"x-sandbox" = "box"/);
  assert.match(wrote['/home/agent/.codex/config.toml'], /^check_for_update_on_startup = false$/m, 'no "Update available" dialog parks the worker at start');
  assert.ok(wrote['/home/agent/standards/internal-review-codex.md'], 'the review prompt the brief names');
  const again = {};
  await restoreBaseline('box', 'codex', { put: async (p, t) => { again[p] = t; }, read: async () => 'model = "gpt"\ncheck_for_update_on_startup = true\n', secret: 's', secrets: async () => {}, mcpLoad: async () => {}, tools: async () => {}, standing: async () => {} });
  assert.equal((again['/home/agent/.codex/config.toml'].match(/check_for_update_on_startup/g) || []).length, 1);
  assert.match(again['/home/agent/.codex/config.toml'], /^check_for_update_on_startup = false$/m);
});

test("a quit command left sitting in Codex's input box is submitted again, so the between-jobs restart exits (W-326)", async () => {
  const { exitChoice } = await import('../hosts/sbx.mjs');
  const codex = '• Final report: PR #8650, head abc1234.\n\n› /quit\n\n  ? for shortcuts                                   100% context left\n';
  assert.equal(exitChoice(codex, '/quit'), 'enter');
  assert.equal(exitChoice('• Final report.\n\n› \n', '/quit'), null, 'an empty input box needs nothing');
  assert.equal(exitChoice('Background work is running\n  1. Exit and stop tasks\n', '/exit'), '1', 'the dialog answer still wins');
});

test("a Codex that dropped the quit while booting reads as idle at its prompt, so the quit is typed again (W-652: recycle of sbx: stream-2, 12-03 20:41Z)", async () => {
  const { idlePrompt } = await import('../hosts/sbx.mjs');
  assert.equal(idlePrompt('>_ OpenAI Codex (v0.166.0)\n\n› Ask Codex to do anything\n\n  GPT-6-Sol medium · ~/built-rails-a\n'), true);
  assert.equal(idlePrompt('• Final report.\n\n› \n'), true, 'an empty box');
  assert.equal(idlePrompt('› /quit\n'), false, 'the quit still sitting there is the Enter case');
  assert.equal(idlePrompt('• Working (12s • esc to interrupt)\n'), false, 'a busy agent');
});

test("a sandbox's baseline puts the worker's skills in its skills dir (W-444: after the 02:44Z recycle sbx: stream-1 had no internal-review)", async () => {
  const { installSkills } = await import('../hosts/sbx.mjs');
  const wrote = {};
  await installSkills('box', async (p, t) => { wrote[p] = t; });
  assert.match(wrote['/home/agent/.claude/skills/internal-review/SKILL.md'] || '', /^---\nname: internal-review/);
});

test("a recreated sandbox gets the checkout's pinned Ruby as a prebuilt download, never a compile from the blocked ruby-lang.org (W-448: image has 3.4.8, main pins 3.4.12)", async () => {
  const { restoreBaseline, pinnedToolsCommand } = await import('../hosts/sbx.mjs');
  const ran = [];
  await restoreBaseline('box', 'codex', { put: async () => {}, read: async () => '', secret: 's', secrets: async () => {}, mcpLoad: async () => {}, tools: async sb => ran.push(sb), standing: async () => {} });
  assert.deepEqual(ran, ['box']);
  assert.match(pinnedToolsCommand, /MISE_RUBY_COMPILE=false mise install/);
  assert.match(pinnedToolsCommand, /^cd '?\/Users\/[^ ]+\/[\w-]+'? && /);
  // W-451: the host checkout can sit on an old release branch (3.4.12) while main pins 3.4.13.
  assert.match(pinnedToolsCommand, /MISE_RUBY_COMPILE=false mise install "ruby@\$\(git show origin\/main:\.ruby-version\)"/);
});

test('a sandbox baseline pins a gh that can edit PRs, ahead of the image apt gh (W-1228)', async () => {
  const { pinnedToolsCommand, SBX_GH } = await import('../hosts/sbx.mjs');
  assert.match(pinnedToolsCommand, new RegExp(`&& mise use -g gh@${SBX_GH.replace(/\./g, '\\.')} &&`));
  const [maj, min] = SBX_GH.split('.').map(Number);
  assert.ok(maj > 2 || min >= 97, 'gh 2.46 (the image apt one) still asks for projectCards');
});

test("a recreated sandbox also gets the Ruby the host's origin/main pins, since the VM clone's origin/main can predate the bump (W-781: stream-2 got 3.4.12, main pins 3.4.13)", async () => {
  const { pinnedToolsFor } = await import('../hosts/sbx.mjs');
  assert.match(pinnedToolsFor('3.4.13'), /&& MISE_RUBY_COMPILE=false mise install ruby@3\.4\.13$/);
  assert.doesNotMatch(pinnedToolsFor('3.4.13; rm -rf ~'), /rm -rf/, 'only a plain version reaches the shell');
  assert.doesNotMatch(pinnedToolsFor(null), /ruby@3/);
});

test("a finished record's leftover worktree doesn't block a recycle; it is dropped with the sandbox and named (W-493: w439-r5)", async () => {
  const { releaseFinished } = await import('../core/recycle.mjs');
  const works = { 'W-439': { id: 'W-439', phase: 'cancelled' }, 'W-440': { id: 'W-440', phase: 'fixes' } };
  const found = [
    { path: '/tmp/claude-1000/x/scratchpad/w439-r5', problem: '1 uncommitted change(s)', blocking: true },
    { path: '/tmp/claude-1000/x/scratchpad/w440-r2', problem: '1 uncommitted change(s)', blocking: true },
    { path: '/home/agent/app-checkout', problem: '2 uncommitted change(s)', blocking: true },
  ];
  assert.deepEqual(releaseFinished(found, works).map(p => [p.path.split('/').at(-1), p.blocking, p.problem]), [
    ['w439-r5', false, '1 uncommitted change(s), and W-439 is cancelled'],
    ['w440-r2', true, '1 uncommitted change(s)'],
    ['app-checkout', true, '2 uncommitted change(s)'],
  ]);
});

test('a disk reading is logged when it moves 5 points from the last logged one or crosses a threshold (W-552)', async () => {
  const { diskNote } = await import('../core/recycle.mjs');
  const T = [0.75, 0.9];
  assert.equal(diskNote('sbx: s', null, 0.5, T), 'disk sbx: s: 50%', 'the first reading');
  assert.equal(diskNote('sbx: s', 0.5, 0.53, T), null);
  assert.equal(diskNote('sbx: s', 0.5, 0.55, T), 'disk sbx: s: 55% (was 50%)');
  assert.equal(diskNote('sbx: s', 0.73, 0.76, T), 'disk sbx: s: 76% (was 73%), crossed 75%');
  assert.equal(diskNote('sbx: s', 0.92, 0.88, T), 'disk sbx: s: 88% (was 92%), crossed 90%');
  assert.equal(diskNote('sbx: s', 0.5, null, T), null, 'no reading, nothing logged');
});

test('past the hard stop, a running job is named so its supervisor can park it and let the recycle run (W-550)', () => {
  const u = { id: 'u', supervisor: { label: S, status: 'idle' }, worker: { label: 'sbx: s', status: 'working', sandbox: 'box' } };
  const running = { 'W-9': { id: 'W-9', stream: S, assignments: [{ id: 'R3', status: 'started' }] } };
  const at = (pct, works = running) => planRecycles({ units: [u], health: { u: { diskPct: pct } }, works, supervisors: [S], hardStop: 0.9 }).stop;
  assert.deepEqual([...at(0.92)], [[S, { work: 'W-9', assignment: 'R3', diskPct: 0.92 }]]);
  assert.equal(at(0.85).size, 0, 'between the thresholds only the drain applies');
  assert.equal(at(0.95, { 'W-9': { ...running['W-9'], assignments: [{ id: 'R3', status: 'blocked', waitingOn: 'disk' }] } }).size, 0, 'already parked');
});

test("a recycled Codex sandbox keeps its sign-in: the old sandbox's own auth goes into the fresh one, nowhere else (W-570)", async () => {
  const { carryCodexLogin } = await import('../hosts/sbx.mjs');
  const written = [];
  assert.equal(await carryCodexLogin(async () => '{"tokens":"t"}', async text => written.push(text)), true);
  assert.deepEqual(written, ['{"tokens":"t"}']);
  assert.equal(await carryCodexLogin(async () => '', async text => written.push(text)), false, 'nothing to carry: Alex signs it in, and the login check raises it');
  assert.equal(written.length, 1);
});

test("a quit swallowed by Codex's rate-limit nudge keeps the current model, never the 'never show again' choice, and a stuck pane's screen is quoted (W-652)", async () => {
  const { exitChoice, stuckScreen } = await import('../hosts/sbx.mjs');
  const screen = '  Approaching rate limits\n  Switch to gpt-6-luna for lower credit usage?\n\n› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.\n  2. Keep current model\n  3. Keep current model (never show again)  Hide future rate limit reminders about switching models\n\n  enter select · esc back\n';
  assert.equal(exitChoice(screen, '/quit'), '2');
  assert.equal(exitChoice(screen.replace('2. Keep current model\n', '4. Keep current model\n'), '/quit'), '4', 'the number shown, not a guess');
  assert.match(stuckScreen(screen), /Keep current model \(never show again\).*enter select/);
});

test("a quit typed into Codex's Agent command center backs out of it first; the same words in a transcript don't (W-652)", async () => {
  const { exitChoice, idlePrompt } = await import('../hosts/sbx.mjs');
  const screen = '  Agent command center\n\n  › /quit\n\n  No tasks yet\n\n  esc back   enter open\n';
  assert.equal(exitChoice(screen, '/quit'), 'esc', 'Esc, not an Enter into its search box');
  assert.equal(exitChoice('• I closed the Agent command center.\n\n› /quit\n', '/quit'), 'enter');
  assert.equal(idlePrompt('› Ask Codex to do anything\n'), true, 'back at the prompt, the exit loop types the quit again');
});

test('generated annotate_models schema comments in a checkout are reported but never block its recycle; a real change still does (W-688)', async () => {
  const { PREFLIGHT, parsePreflight } = await import('../hosts/sbx.mjs');
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/spamton-preflight-`), sh = c => execFileSync('bash', ['-c', c], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  sh(`git init -q --bare -b main origin.git
    git clone -q origin.git repo 2>/dev/null && cd repo
    printf '# == Schema Information\\n#\\n#  a :int\\n#  b :int\\n#  c :int\\n#  d :int\\n#  id :bigint\\nclass Company\\nend\\n' > company.rb && printf 'class Person\\nend\\n' > person.rb
    git add . && git commit -q -m base && git push -q origin main
    printf '# == Schema Information\\n#\\n#  a :int\\n#  b :int\\n#  c :int\\n#  d :int\\n#  id :bigint\\n#  customer_health_champion_id :integer\\nclass Company\\nend\\n' > company.rb`);
  writeFileSync(`${dir}/pf.sh`, PREFLIGHT);
  const rows = () => parsePreflight(sh(`WORKSPACE_DIR=${dir}/repo bash pf.sh`)).filter(r => r.path.endsWith('/repo'));
  assert.deepEqual(rows().map(r => [r.problem, r.blocking]), [['1 file(s) with only generated annotate_models schema comments changed', false]]);
  sh(`cd repo && printf 'class Person\\n  def x; end\\nend\\n' > person.rb`);
  assert.deepEqual(rows().filter(r => r.blocking).map(r => r.problem), ['1 uncommitted change(s)'], 'real work still blocks');
});

test('a held stream is never drained or recycled for disk, but its same-sandbox restart still runs (W-690)', () => {
  const S = 'sup: s', u = { id: 'u', supervisor: { label: S }, worker: { label: 'sbx: s', status: 'idle' } };
  const held = planRecycles({ units: [u], health: { u: { diskPct: 0.95 } }, works: {}, supervisors: [S], hold: { [S]: 'W-690' } });
  assert.equal(held.drain.size, 0); assert.deepEqual(held.due, []); assert.equal(held.stop.size, 0);
  assert.deepEqual(planRecycles({ units: [u], health: { u: { diskPct: 0.95 } }, works: {}, supervisors: [S] }).due.map(d => d.unit), ['u'], 'unheld, the same disk recycles');
  const restart = planRecycles({ units: [u], health: { u: { diskPct: 0.5, agentSince: null } }, works: {}, supervisors: [S], restartStale: true, hold: { [S]: 'W-690' } });
  assert.deepEqual(restart.due.map(d => !!d.restart), [true]);
});

test('a sandbox that fails its health checks for 10 min is hung; a single failed check is not (W-703)', async () => {
  const { hungWorkers, execDetail } = await import('../core/recycle.mjs');
  const detail = execDetail('Command failed: sbx exec herdr-claude-code-ad7960e5d7f2 sh -c df -P /\nERROR: guest is not running anything; stop and start the sandbox\n');
  assert.equal(detail, 'ERROR: guest is not running anything; stop and start the sandbox');
  const t0 = Date.parse('2026-12-01T02:55:56Z'), failing = { 'stream-1': { since: t0, detail } };
  assert.deepEqual(hungWorkers(failing, t0 + 5 * 60000), [], 'one check later is still a blip');
  assert.deepEqual(hungWorkers(failing, t0 + 35 * 60000), [{ unit: 'stream-1', since: t0, mins: 35, detail }]);
});

test('a sandbox counts as running from sbx ls --json, whatever the table shows (W-720: sbx 0.50.1 prints "● running")', async () => {
  const { listsRunning } = await import('../hosts/sbx.mjs');
  const ls = JSON.stringify([{ name: 'herdr-a', agent: 'claude', status: 'running' }, { name: 'sbx-b', agent: 'claude', status: 'stopped' }]);
  assert.deepEqual([listsRunning(ls, 'herdr-a'), listsRunning(ls, 'sbx-b'), listsRunning(ls, 'gone'), listsRunning('', 'herdr-a')], [true, false, false, false]);
});

test("a recycled Codex sandbox keeps the old one's model and answered model prompts, so it starts without the \"Meet GPT-6 Sol\" picker (W-739)", async () => {
  const { withModelChoice } = await import('../hosts/sbx.mjs');
  const fresh = 'check_for_update_on_startup = false\napproval_policy = "never"\nmodel = "gpt-5.6-sol"\nmodel_reasoning_effort = "medium"\n\n[tui]\nscreen_reader_detection_done = true\n';
  const old = 'model = "gpt-6.2-sol"\n\n[mcp_servers.x]\nurl = "u"\n\n[notice.model_migrations]\n"gpt-5.6-sol" = "gpt-6.2-sol"\n';
  const out = withModelChoice(fresh, old);
  assert.match(out, /^model = "gpt-6\.2-sol"$/m);
  assert.doesNotMatch(out, /gpt-5\.6-sol" *$|^model = "gpt-5\.6-sol"/m);
  assert.match(out, /\[notice\.model_migrations\]\n"gpt-5\.6-sol" = "gpt-6\.2-sol"/);
  assert.match(out, /model_reasoning_effort = "medium"[\s\S]*\[tui\]/, 'the rest of the fresh config stays');
  assert.doesNotMatch(out, /mcp_servers\.x/, 'only the model and its notices carry over');
  assert.equal(withModelChoice(fresh, ''), fresh, 'no old config: unchanged');
});

test('a sandbox agent session with no factory MCP handshake since it started is named, and restarted at the next gap (W-804)', () => {
  const boot = 1_000_000, now = boot + 3_600_000, started = boot + 600_000;
  const units = [{ id: 'u', supervisor: { label: S }, worker: { label: 'sbx: s', sandbox: 'box', status: 'idle' } }];
  const health = { u: { diskPct: 0.3, agentSince: started } };
  const at = inits => toollessWorkers({ units, health, inits, since: boot, now });
  assert.deepEqual(at({}).map(t => t.unit), ['u'], 'never initialized');
  assert.deepEqual(at({ box: started - 3_000_000 }).map(t => t.unit), ['u'], 'only an earlier session initialized');
  assert.deepEqual(at({ box: started + 2000 }), [], 'initialized after it started');
  assert.deepEqual(at({ box: started - 20_000 }), [], 'agentSince is approximate: a handshake just before it counts');
  assert.deepEqual(toollessWorkers({ units, health: { u: { agentSince: boot - 1 } }, inits: {}, since: boot, now }), [], 'a session older than this factory is not judged');
  assert.deepEqual(toollessWorkers({ units, health, inits: {}, since: boot, now: started + 60_000 }), [], 'a just-started session gets time to connect');
  const plan = (status, works) => planRecycles({ units: [{ ...units[0], worker: { ...units[0].worker, status } }], health, works, supervisors: [S], restartStale: true, toolless: new Set(['u']), sessions: {}, now });
  assert.equal(plan('idle', free).due[0]?.restart, true, 'restarted between jobs');
  assert.equal(plan('idle', free).due[0]?.toolless, true, 'marked toolless, so its baseline is restored before the restart (W-1492)');
  assert.equal(plan('working', busy).due.length, 0, 'never mid-job');
});

// W-824: sup: stream-2 parked W-758 R1 and W-634 R9 "on fresh task-boundary session"; each park and each new dispatch
// wrote on the stream, so the quiet spell the stale-session restart waits for never came, and the stream sat idle.
test('a job parked waiting on a fresh session restarts the idle worker at once and names the jobs to resume, once', () => {
  const park = '2026-12-04T23:46:00.000Z', now = Date.parse('2026-12-04T23:47:00.000Z');
  const parkedOn = (id, waitingOn) => ({ id, kind: 'implementation', status: 'blocked', waitingOn, waitingActor: 'other', at: park, history: [{ status: 'queued', at: '2026-12-04T23:40:00.000Z' }, { status: 'started', at: park }] });
  const works = { 'W-758': { id: 'W-758', stream: S, assignments: [parkedOn('R1', 'Factory fleet: fresh task-boundary session after W-748 implementation')], updates: [{ by: S, at: '2026-12-04T23:46:50.000Z' }] },
    'W-753': { id: 'W-753', stream: S, assignments: [parkedOn('R1', 'W-758')] } };
  const run = (session, status = 'done') => planRecycles({ units: [unit(status)], health: { u: { diskPct: 0.5, agentSince: session } }, works, supervisors: [S], sessions: { u: session }, now, restartStale: true }).due;
  assert.deepEqual(run(Date.parse('2026-12-04T23:08:00.000Z')), [{ unit: 'u', to: S, worker: unit('done').worker, restart: true, resume: ['W-758 R1'] }], 'within the quiet spell, still due');
  assert.deepEqual(run(Date.parse('2026-12-04T23:46:30.000Z')), [], 'a session begun after the park is already fresh: no second restart');
  assert.deepEqual(run(Date.parse('2026-12-04T23:08:00.000Z'), 'working'), [], 'never while its agent is working');
  works['W-758'].assignments[0].history.push({ status: 'blocked', at: '2026-12-04T23:46:45.000Z' });
  assert.deepEqual(run(Date.parse('2026-12-04T23:46:30.000Z'))[0]?.resume, ['W-758 R1'], 'a renewed fresh-session wait supersedes the old park');
  assert.deepEqual(run(Date.parse('2026-12-04T23:46:50.000Z')), [], 'a session begun after the renewed wait satisfies it');
});

test('the factory Codex bridge leaves model selection to the sandbox settings and verifies the running footer', async () => {
  const { codexBridgeArgs, codexFooter } = await import('../hosts/sbx.mjs');
  assert.deepEqual(codexBridgeArgs(['--profile', 'factory', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort="high"',
    '--config=model="gpt-6.2-astra"', '--model=gpt-6.2-astra', '-c', 'check_for_update_on_startup=false']),
    ['--profile', 'factory', '-c', 'check_for_update_on_startup=false']);
  assert.deepEqual(codexFooter('  > gpt-6.2-astra high was selected earlier\n  gpt-6.2-sol medium · /worktree'), { model: 'gpt-6.2-sol', effort: 'medium' });
  assert.equal(codexFooter('gpt-6.2-sol medium'), null);
  assert.equal(codexFooter('The worker should use gpt-6.2-sol medium'), null);
});

test("a retype that merged with an unsent quit (\"/quitquit\") is cleared and typed again, not left in the box (W-652, sbx: stream-2 12-07 22:38Z)", async () => {
  const { exitChoice } = await import('../hosts/sbx.mjs');
  assert.equal(exitChoice('• Started.\n\n› /quit/quit\n\n  GPT-6-Sol medium\n', '/quit'), 'retype');
  assert.equal(exitChoice('› /quitquit\n', '/quit'), 'retype', 'the form seen on 12-07');
  assert.equal(exitChoice('› /quit/quit/quit\n', '/quit'), 'retype');
  assert.equal(exitChoice('› /quit\n', '/quit'), 'enter', 'one quit is still just submitted');
  assert.equal(exitChoice('› /quit the old job\n', '/quit'), null, 'other text is left alone');
  assert.equal(exitChoice('› /exit/exit\n', '/exit'), 'retype', 'Claude too');
});

// W-1055: Sentry is standing for every sandbox; AWS stays behind Alex's request.
test('every restored sandbox, Claude or Codex, is allowed sentry.io, and no AWS host is standing', async () => {
  const { restoreBaseline, STANDING_HOSTS } = await import('../hosts/sbx.mjs');
  const { obsHosts } = await import('../core/aws-access.mjs');
  const allowed = [];
  await restoreBaseline('box', 'codex', { put: async () => {}, read: async () => '', secret: 's', secrets: async () => {}, mcpLoad: async () => {}, tools: async () => {}, standing: async sb => allowed.push(sb) });
  assert.deepEqual(allowed, ['box']);
  assert.deepEqual(STANDING_HOSTS, ['sentry.io']);
  const aws = obsHosts('x\n        allow:\n          - sts.us-west-2.amazonaws.com\n          - logs.us-east-1.amazonaws.com\n          - sentry.io\n');
  assert.deepEqual(aws.filter(h => h.endsWith('amazonaws.com') && STANDING_HOSTS.includes(h)), [], 'an AWS host is only ever allowed by an approved request');
  assert.ok(STANDING_HOSTS.every(h => !/amazonaws\.com$/.test(h)));
});

test('a finished recycle lifts its own drain, so the stream is not told it is still recycling (W-1232)', () => {
  const live = readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8');
  assert.match(live, /const replaced = \([^\n]*\) => \{ drain\.delete\(d\.to\);/);
  assert.match(live, /drain\.set\(d\.to, `recycling [\s\S]*?if \(r\.ok\) replaced\(dropped\);/);
});

test('a worker whose pane fell back to its shell is restarted after two readings, not skipped (W-652, sbx: stream-2 12-16 20:22Z)', async () => {
  const { keepSandboxes } = await import('../core/recycle.mjs');
  const u = { id: 'u', supervisor: { label: S, status: 'idle' }, worker: { label: 'sbx: s', status: 'unknown', running: null, sandbox: null } };
  const live = { worker: { label: 'sbx: s', sandbox: 'box-2' } }, host = { worker: { label: 'Host / job', sandbox: null } };
  keepSandboxes([u, live, host, { worker: null }], { 'sbx: s': 'box-1' });
  assert.equal(u.worker.sandbox, 'box-1');
  assert.equal(live.worker.sandbox, 'box-2', 'a sandbox read from the pane wins');
  assert.equal(host.worker.sandbox, null);
  const plan = goneTwice => planRecycles({ units: [u], health: { u: { diskPct: null, agentSince: null } }, works: free, supervisors: [S], restartStale: true, goneTwice }).due;
  assert.deepEqual(plan(new Set()), [], 'one reading may fall between a quit and its relaunch');
  assert.deepEqual(plan(new Set(['u'])).map(d => [d.unit, d.restart]), [['u', true]]);
  assert.match(readFileSync(new URL('../bin/live.mjs', import.meta.url), 'utf8'), /keepSandboxes\(fleet\.units, workersOf\(\)\)/);
});

test('a restart holds the sandbox awake until the agent is back, so sbx never auto-stops it in between (W-652)', async () => {
  const { holdAwake } = await import('../hosts/sbx.mjs');
  const calls = [];
  const release = holdAwake('box-1', (cmd, args) => { calls.push([cmd, ...args.slice(0, 3)]); return { on() {}, kill: () => calls.push('killed') }; });
  assert.deepEqual(calls, [['sbx', 'exec', 'box-1', 'sleep']]);
  release();
  assert.equal(calls.at(-1), 'killed');
  assert.match(readFileSync(new URL('../hosts/sbx.mjs', import.meta.url), 'utf8'), /holdAwake\(worker\.sandbox\);\n  try \{ return await relaunch\([^\n]*finally \{ release\(\); \}/);
});

test('a recycle preflight that cannot run reports the push state as unknown, not as work to push or discard (W-1235: M-14692, stream-2 at 90%)', async () => {
  const { preflight } = await import('../hosts/sbx.mjs');
  const fail = e => async () => { throw Object.assign(new Error('Command failed: sbx exec box bash -lc <script>'), e); };
  const [timedOut] = await preflight({ sandbox: 'box' }, fail({ killed: true, signal: 'SIGTERM', stderr: '' }));
  assert.deepEqual([timedOut.blocking, timedOut.unknown], [true, true], 'the recycle waits and retries; nobody is told to push');
  assert.match(timedOut.problem, /couldn't run \(it timed out after 120s\)/);
  assert.match((await preflight({ sandbox: 'box' }, fail({ stderr: 'warn\nsandbox box is not running\n' })))[0].problem, /\(sandbox box is not running\)/);
  assert.deepEqual(await preflight({ sandbox: 'box' }, async () => ({ stdout: '' })), [], 'a clean sandbox still has nothing to keep');
});

test("a recycle saves the sandbox's uncommitted edits and unpushed commits to the host as patches, and what it can't save still blocks (W-1388)", async () => {
  const { salvage } = await import('../hosts/sbx.mjs');
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const dir = mkdtempSync(`${tmpdir()}/spamton-salvage-`), sh = c => execFileSync('bash', ['-c', c], { cwd: dir, encoding: 'utf8', env });
  sh(`git init -q -b main repo && cd repo && echo a > a.rb && git add . && git commit -q -m base && git update-ref refs/factory/main HEAD
    echo b > b.rb && git add . && git commit -q -m 'unpushed work' && echo edit >> a.rb`);
  const exec = async (bin, args) => ({ stdout: execFileSync('bash', ['-c', args.at(-1)], { encoding: 'utf8', env }) });
  const repo = `${dir}/repo`, out = `${dir}/saved`;
  const problems = [
    { path: repo, problem: '1 uncommitted change(s)', blocking: true },
    { path: repo, problem: "commits GitHub doesn't have (0 day(s) old)", blocking: true },
    { path: '(preflight)', problem: "the check couldn't run", blocking: true, unknown: true },
    { path: repo, problem: '2 untracked file(s)', blocking: false },
  ];
  const r = await salvage({ sandbox: 'sb' }, problems, { dir: out, exec });
  assert.deepEqual(r.map(p => p.blocking), [false, false, true, false], 'saved ones stop blocking; an unknown check never does');
  assert.match(readFileSync(`${out}/repo.uncommitted.patch`, 'utf8'), /\+edit/);
  assert.match(readFileSync(`${out}/repo.commits.patch`, 'utf8'), /Subject: \[PATCH\] unpushed work/);
  assert.match(r[0].problem, /saved to .*repo\.uncommitted\.patch/);
  const failed = await salvage({ sandbox: 'sb' }, problems.slice(0, 1), { dir: out, exec: async () => { throw new Error('sbx exec failed'); } });
  assert.equal(failed[0].blocking, true, 'a patch that could not be read keeps the recycle blocked');
  const empty = await salvage({ sandbox: 'sb' }, problems.slice(0, 1), { dir: out, exec: async () => ({ stdout: '' }) });
  assert.equal(empty[0].blocking, true, 'nor does an empty one count as saved');
});
