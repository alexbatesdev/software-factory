// Worker host adapter for Docker sandboxes (sbx). Every host adapter exports the same three calls, so a cloud host
// (an EC2 instance, say) swaps in through config `recycle.host` without the factory changing:
//   health(worker) → {diskPct}          the worker's disk use, 0..1
//   preflight(worker) → [{path, problem, blocking}] work that would die with the host; cycle only with no blocking item
//   recycle(worker, log) → {ok, detail}  replace the host and start a fresh agent in the worker's pane
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { sandboxToken } from '../core/sandbox-seat.mjs';
import { STANDARDS, MIRROR, IN_SANDBOX, CODEX_REVIEW, standardsClaudeMd } from './standards.mjs';
import { QUIT } from '../fleet/factory.mjs';

const run = promisify(execFile);
// The herdr sbx plugin owns the pane ↔ sandbox mapping; its bridge's start mode recreates a missing sandbox from it.
export const PLUGIN = join(homedir(), '.config/herdr/plugins/github/sbx.sandbox-95a2fab8176f');
const STATE = join(homedir(), '.local/state/herdr/plugins/sbx.sandbox'), CONFIG = join(homedir(), '.config/herdr/plugins/config/sbx.sandbox');
const pause = ms => new Promise(r => setTimeout(r, ms));

/** Use% of the root filesystem from `df -P /`, as 0..1. */
export const parseDf = out => { const m = String(out).trim().split('\n').at(-1)?.match(/\s(\d+)%\s/); return m ? Number(m[1]) / 100 : null; };

/**
 * Each worktree's risk. Blocking: tracked uncommitted changes, or commits under STALE_DAYS old that GitHub doesn't have
 * or has moved past. Older ones are reported but don't block: a restack replaced them, or the work was abandoned.
 */
const STALE_DAYS = 3;
// GitHub unreachable: still blocks the recycle, but is no evidence the work is unpushed (W-549).
const UNKNOWN = { problem: "GitHub couldn't be asked whether it has these commits", blocking: true, unknown: true };
export function parsePreflight(out) {
  return String(out).split('\n').filter(Boolean).map(l => l.split('\t')).flatMap(([path, dirty, state, age, untracked, head, url, generated]) => [
    ...(Number(generated) > 0 ? [{ path, problem: `${generated} file(s) with only generated annotate_models schema comments changed`, blocking: false }] : []),
    ...(Number(dirty) > 0 ? [{ path, problem: `${dirty} uncommitted change(s)`, blocking: true }] : []),
    ...(Number(untracked) > 0 ? [{ path, problem: `${untracked} untracked file(s)`, blocking: false }] : []),
    ...(state === 'unpushed' ? [{ path, problem: `commits GitHub doesn't have (${age} day(s) old)`, blocking: Number(age) < STALE_DAYS, head, url }] : []),
    ...(state === 'unknown' ? [{ path, ...UNKNOWN }] : []),
    ...(state === 'replaced' ? [{ path, problem: `replaced on GitHub by a newer push (${age} day(s) old)`, blocking: Number(age) < STALE_DAYS }] : []),
  ]);
}

// Workers push by HTTPS URL (SSH is blocked in the VM), which never updates origin/* refs, so "pushed" is asked of GitHub:
// HEAD is a branch tip there, inside its branch, or inside main; the host asks GitHub about the rest (settleOnGitHub).
// Build output and spamton-* don't count, nor a file whose only changes are annotate_models "Schema Information" comments (W-688).
// Prints `<path>\t<tracked changes>\t<ok|replaced|unpushed|unknown>\t<days since HEAD's commit>\t<untracked files>\t<HEAD>\t<remote>\t<generated files>`.
const BUILT_RAILS_SBX = '/Users/alex.bates/Code/repos/built-rails-a';
export const PREFLIGHT = `cd "$WORKSPACE_DIR" 2>/dev/null || cd ${BUILT_RAILS_SBX}
url=$(git remote get-url origin | sed -E 's#^git@github.com:#https://github.com/#')
heads=$(git ls-remote --heads "$url" 2>/dev/null) || reach=no
git fetch -q "$url" main:refs/factory/main </dev/null 2>/dev/null
git worktree list --porcelain | sed -n 's/^worktree //p' | while read -r d; do
  st=$(git -C "$d" status --porcelain 2>/dev/null | grep -vE ' public/javascripts/| spamton-')
  dirty=$(printf '%s\\n' "$st" | grep -v '^??' | grep -c . ); untracked=$(printf '%s\\n' "$st" | grep -c '^??')
  gen=0
  for f in $(printf '%s\\n' "$st" | sed -n 's/^ M //p'); do
    ch=$(git -C "$d" diff -U0 -- "$f" | grep -E '^[+-]' | grep -vE '^(\\+\\+\\+|---) ')
    if [ -n "$ch" ] && ! printf '%s\\n' "$ch" | grep -qvE '^[+-]#' && grep -q 'Schema Information' "$d/$f"; then gen=$((gen + 1)); fi
  done
  dirty=$((dirty - gen))
  head=$(git -C "$d" rev-parse HEAD); branch=$(git -C "$d" symbolic-ref --short -q HEAD)
  age=$(( ( $(date +%s) - $(git -C "$d" log -1 --format=%ct) ) / 86400 ))
  if printf '%s\\n' "$heads" | cut -f1 | grep -qx "$head" || git -C "$d" merge-base --is-ancestor "$head" refs/factory/main 2>/dev/null; then state=ok
  elif [ -n "$branch" ] && printf '%s\\n' "$heads" | grep -q "refs/heads/$branch$"; then
    if git -C "$d" fetch -q "$url" "$branch" </dev/null 2>/dev/null && git -C "$d" merge-base --is-ancestor "$head" FETCH_HEAD; then state=ok; else state=replaced; fi
  elif [ "$reach" = no ]; then state=unknown
  else state=unpushed; fi
  printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$d" "$dirty" "$state" "$age" "$untracked" "$head" "$url" "$gen"
done`;

/** `df -P /`, then `--`, then the agent's elapsed seconds (none when no agent runs) and `stale-deps <worktree>` lines, as {diskPct, agentSince (epoch ms), depsStale}. */
export function parseHealth(out, nowMs = Date.now()) {
  const [df, rest = ''] = String(out).split('\n--\n'), lines = rest.split('\n');
  const agent = lines.filter(l => !l.startsWith('stale-deps ')).join('\n').trim(), secs = Number(agent);
  return { diskPct: parseDf(df), agentSince: agent && Number.isFinite(secs) ? nowMs - secs * 1000 : null,
    depsStale: lines.filter(l => l.startsWith('stale-deps ')).map(l => l.slice(11)) };
}

/** Disk use, the elapsed seconds of the sandbox's terminal-attached agent, then the shared install when it
 * was made from a lockfile other than main's, and each worktree linking one made from another lockfile than its own
 * (W-834: pnpm then refuses to run, ERR_PNPM_VERIFY_DEPS_BEFORE_RUN; the next worktree to link a stale shared install hits it too). */
export const healthCmd = (agent = 'claude') => `df -P /; echo --
# Detached agent processes can outlive the interactive session.
ps -C ${agent} -o tty=,stat=,etimes= | awk '
  $1 != "?" && $2 !~ /^Z/ && $3 ~ /^[0-9]+$/ {
    if (!found || $3 > age) age = $3
    found = 1
  }
  END { if (found) print age }'
cd "$WORKSPACE_DIR" 2>/dev/null || cd ${BUILT_RAILS_SBX} 2>/dev/null || exit 0
[ -f node_modules/.pnpm/lock.yaml ] && git rev-parse -q --verify refs/factory/main >/dev/null && ! git show refs/factory/main:pnpm-lock.yaml | cmp -s - node_modules/.pnpm/lock.yaml && echo "stale-deps $PWD (main's lockfile)"
git worktree list --porcelain | sed -n 's/^worktree //p' | while read -r d; do
  l=$(readlink "$d/node_modules") && [ -f "$l/.pnpm/lock.yaml" ] && [ -f "$d/pnpm-lock.yaml" ] && ! cmp -s "$l/.pnpm/lock.yaml" "$d/pnpm-lock.yaml" && echo "stale-deps $d"
done; true`;

/** A report a review linked by a checkout-relative path, or one starting with a sibling worktree's folder (W-513): the first match. */
export const reportCmd = rel => rel.startsWith('/') ? `[ -f "${rel}" ] || exit 3; echo "${rel}"; base64 < "${rel}" | tr -d '\\n'` : `cd "$WORKSPACE_DIR" 2>/dev/null || cd ${BUILT_RAILS_SBX}
for d in $(git worktree list --porcelain | sed -n 's/^worktree //p'); do for f in "$d/${rel}" "$(dirname "$d")/${rel}"; do [ -f "$f" ] && { echo "$f"; base64 < "$f" | tr -d '\\n'; exit 0; }; done; done; exit 3`;
export async function readReport(sandbox, rel) {
  if (!/^[\w./-]+$/.test(rel) || rel.includes('..')) throw new Error(`${rel} is not a checkout path`);
  const { stdout } = await run('sbx', ['exec', sandbox, 'bash', '-lc', reportCmd(rel)], { timeout: 60000, maxBuffer: 16 << 20 })
    .catch(e => { throw new Error(e.code === 3 ? `${rel} is in no worktree of ${sandbox}` : e.message); });
  const [found, b64 = ''] = stdout.split('\n');
  return { found, bytes: Buffer.from(b64, 'base64') };
}

export async function health(worker) {
  // A pane back at its shell has no agent, whatever the sandbox says (a start that died, e.g. Codex at bootstrap).
  if (worker.ref && await atShell(worker).catch(() => false)) return { diskPct: null, agentSince: null };
  const { stdout } = await run('sbx', ['exec', worker.sandbox, 'sh', '-c', healthCmd(worker.agent)], { timeout: 20000 });
  return parseHealth(stdout);
}

/** An unpushed HEAD GitHub still has (a deleted branch its PR keeps, W-542) is pushed. Asked from the host: a full sandbox can't write (W-543). */
export async function settleOnGitHub(found, exists = hasCommit) {
  const held = await Promise.all(found.map(p => p.head && p.url ? exists(p.url, p.head).catch(() => null) : false));
  return found.flatMap((p, i) => held[i] === null ? [{ path: p.path, ...UNKNOWN }] : held[i] ? [] : [p]);
}
async function hasCommit(url, sha) {
  const slug = String(url).match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1];
  if (!slug || !/^[0-9a-f]{40}$/.test(sha)) return false;
  return run('gh', ['api', `repos/${slug}/commits/${sha}`, '--silent'], { timeout: 30000 }).then(() => true, e => {
    if (/\(HTTP 4(04|22)\)/.test(e.stderr || '')) return false;
    throw e;
  });
}

export async function preflight(worker, exec = run) {
  const out = await exec('sbx', ['exec', worker.sandbox, 'bash', '-lc', PREFLIGHT], { timeout: 120000, maxBuffer: 1 << 22 })
    .catch(e => ({ error: e.killed ? 'it timed out after 120s' : String(e.stderr || '').trim().split('\n').at(-1) || e.message.split('\n')[0] }));
  if (out.error) return [{ path: '(preflight)', problem: `the check couldn't run (${out.error}), so whether work would be lost is unknown`, blocking: true, unknown: true }];
  return settleOnGitHub(parsePreflight(out.stdout));
}

export const SALVAGE_DIR = join(homedir(), 'Code/plans/sbx-salvage');
/** W-1388: work a recycle would lose, saved to the host as patches; a saved problem stops blocking, anything unsaved still blocks. */
export async function salvage(worker, problems, { dir = join(SALVAGE_DIR, `${worker.sandbox}-${new Date().toISOString().replace(/[:.]/g, '-')}`), exec = run } = {}) {
  return Promise.all(problems.map(async p => {
    const kind = /uncommitted/.test(p.problem) ? 'uncommitted' : /GitHub|replaced/.test(p.problem) ? 'commits' : null;
    if (!p.blocking || p.unknown || !kind || !p.path.startsWith('/') || p.path.includes("'")) return p;
    const git = kind === 'uncommitted' ? 'git diff --binary HEAD' : 'git format-patch --stdout refs/factory/main..HEAD';
    const out = await exec('sbx', ['exec', worker.sandbox, 'bash', '-lc', `cd '${p.path}' && ${git}`], { timeout: 120000, maxBuffer: 1 << 26 }).catch(() => null);
    if (!out?.stdout?.trim()) return p;
    const file = join(dir, `${p.path.split('/').at(-1)}.${kind}.patch`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, out.stdout);
    return { ...p, problem: `${p.problem}, saved to ${file}`, blocking: false, saved: file };
  }));
}

const plugin = f => import(join(PLUGIN, 'src', f));

export function codexBridgeArgs(args) {
  const kept = [];
  const tuning = /^\s*(model|model_reasoning_effort)\s*=/;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['-m', '--model'].includes(arg) || (['-c', '--config'].includes(arg) && tuning.test(args[i + 1] || ''))) { i++; continue; }
    const inline = /^(?:-c|--config)=(.*)$/.exec(arg);
    if (/^(?:-m|--model)=/.test(arg) || (inline && tuning.test(inline[1]))) continue;
    kept.push(arg);
  }
  return kept;
}

/** The plugin's own start line for this pane: its HERDR_AGENT env is what lets herdr see the agent's status. */
export async function bridgeLine(worker, stateDir = STATE) {
  const [{ bridgeCommand }, { loadConfig }, { getPaneEntry }, { agentForEntry }] = await Promise.all(['action-main.mjs', 'config.mjs', 'state.mjs', 'lifecycle.mjs'].map(plugin));
  const config = loadConfig(CONFIG), entry = getPaneEntry(stateDir, worker.ref);
  if (!entry) throw new Error(`the sbx plugin has no mapping for pane ${worker.ref}`);
  const agent = agentForEntry(config, entry);
  let configDir = CONFIG;
  if (agent.sbxAgent === 'codex') {
    const original = agent.launchArgv.slice(agent.command.length);
    const args = codexBridgeArgs(original);
    if (args.length !== original.length) {
      configDir = join(fileURLToPath(new URL('../data/sbx-bridge/', import.meta.url)), Buffer.from(entry.agentKind).toString('base64url'));
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const dest = join(configDir, 'config.json'), tmp = `${dest}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...config, agentArgs: { ...config.agentArgs, [entry.agentKind]: args } }), { mode: 0o600 });
      renameSync(tmp, dest);
    }
  }
  return bridgeCommand({ pluginEnv: { pluginRoot: PLUGIN, stateDir, configDir, herdrBin: '/opt/homebrew/bin/herdr' }, mode: 'start', paneId: worker.ref, detectionKind: agent.herdrDetectionKind, sbxBin: 'sbx' });
}

/** The sandbox the plugin maps to this pane, or null. */
export async function sandboxOf(paneId, stateDir = STATE) {
  return (await plugin('state.mjs')).getPaneEntry(stateDir, paneId)?.sandboxName || null;
}

/**
 * Move a sandbox's mapping to a new pane, as the plugin's reconnect does for an orphan, so bridgeLine can start it there.
 * Refuses while its old pane is still in herdr or its bridge still runs.
 */
export async function adoptSandbox(sandboxName, paneId, workspaceId, { stateDir = STATE, livePanes }) {
  const [{ loadState, savePaneEntry, deletePaneEntry }, { bridgeIsRunning }] = await Promise.all(['state.mjs', 'lifecycle.mjs'].map(plugin));
  const found = Object.values(loadState(stateDir).panes).filter(e => e.sandboxName === sandboxName);
  if (found.length !== 1) throw new Error(`the sbx plugin maps ${sandboxName} ${found.length} times; expected once`);
  const [entry] = found;
  if (livePanes.includes(entry.paneId)) throw new Error(`pane ${entry.paneId} still holds ${sandboxName}; reconnect it there`);
  if (bridgeIsRunning(entry)) throw new Error(`the bridge for ${sandboxName} is still running`);
  savePaneEntry(stateDir, paneId, { ...entry, workspaceId, sourcePaneId: paneId, adoptedFrom: entry.paneId });
  deletePaneEntry(stateDir, entry.paneId);
}

// Alex's comment hook (every GitHub comment posted as him is 🤖-wrapped). A sandbox's ~/.claude lives in the VM, so
// recreating it (recycle, replace) drops the hook; the factory puts it back. Same matcher as the original sandboxes.
const HOOK_PATH = '/home/agent/.claude/hooks/require-robot-wrapper.sh';
export const ROBOT_HOOK = { matcher: 'Bash|mcp__.*(add_issue_comment|update_issue_comment|add_comment_to_pending_review|pull_request_review_write|create_pull_request_review|add_reply_to_pull_request_comment)',
  hooks: [{ type: 'command', command: `bash ${HOOK_PATH}`, timeout: 10, onFailure: 'block' }] };

// Alex's own switches for things that clutter or park an unattended pane (his ~/.claude/settings.json, 11-05).
export const QUIET = { promptSuggestionEnabled: false, feedbackDrafts: 'off', awaySummaryEnabled: false };

// W-722: the sandbox's Claude signs in as Alex, so his claude.ai connectors (Teamwork, Gmail, Google, GitHub...) would post as him. None load there;
// Teamwork, which a worker used to comment on a customer task, is denied by name too.
export const NO_CONNECTORS = { env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, deny: ['mcp__claude_ai_Teamwork'] };

/** The sandbox's settings with the comment hook present once, the quiet switches set and Alex's claude.ai connectors off; everything else kept. Pure. */
export function withBaseline(settings = {}) {
  const pre = settings.hooks?.PreToolUse || [];
  const hooked = pre.some(h => (h.hooks || []).some(x => x.command === ROBOT_HOOK.hooks[0].command));
  const deny = [...new Set([...(settings.permissions?.deny || []), ...NO_CONNECTORS.deny])];
  return { ...settings, ...QUIET, env: { ...settings.env, ...NO_CONNECTORS.env }, permissions: { ...settings.permissions, deny }, hooks: { ...settings.hooks, PreToolUse: hooked ? pre : [...pre, ROBOT_HOOK] } };
}

// "Make auto mode your default permission mode?" shows at agent start until this is set in ~/.claude.json (W-198).
export const withSeenNudge = state => ({ ...state, hasSeenAutoDefaultNudge: true });
const CLAUDE_STATE = '/home/agent/.claude.json';
/** Mark the auto-mode offer seen. Write it while the agent is stopped: a running Claude rewrites this file from memory. */
export async function markNudgeSeen(sandbox) {
  const cur = await run('sbx', ['exec', sandbox, 'cat', CLAUDE_STATE], { timeout: 60000 }).then(r => JSON.parse(r.stdout), () => ({}));
  if (cur.hasSeenAutoDefaultNudge) return;
  await new Promise((resolve, reject) => { const p = execFile('sbx', ['exec', '-i', sandbox, 'sh', '-c', `cat > ${CLAUDE_STATE}`], { timeout: 60000 }, e => e ? reject(e) : resolve()); p.stdin.end(JSON.stringify(withSeenNudge(cur), null, 2)); });
}

// Codex has no hook, so Alex's comment rule is an instruction in its AGENTS.md (wording from require-robot-wrapper.sh).
export const ROBOT_RULE = "## GitHub comments\n\nAlex's rule: text posted to GitHub as him must have a line '🤖' alone at the start and a line '🤖' alone at the end. "
  + 'That covers every PR or issue comment, review comment, reply and review body (gh pr comment, gh pr review, gh issue comment, gh api comments/replies/reviews, GraphQL comment mutations). '
  + 'Write the body to a file and pass it with --body-file or -F body=@file, wrapped in those two lines.\n';
export const codexAgentsMd = (dir = MIRROR) => `${standardsClaudeMd(dir)}\n${ROBOT_RULE}`;

/** Benny's documents in a sandbox: the files, and the agent's user instructions file so every worker session loads them (Alex, 11-09). */
export async function installStandards(sandbox, put = sbxPut(sandbox), agent = 'claude') {
  for (const name of STANDARDS) await put(`${IN_SANDBOX}/${name}`, readFileSync(join(MIRROR, name), 'utf8'));
  if (agent !== 'codex') return put('/home/agent/.claude/CLAUDE.md', standardsClaudeMd());
  await put(`${IN_SANDBOX}/${CODEX_REVIEW}`, readFileSync(join(MIRROR, CODEX_REVIEW), 'utf8'));
  await put('/home/agent/.codex/AGENTS.md', codexAgentsMd());
}
// The sandbox's built-rails checkout brings its project skills; the board's own skills come from Alex's host (W-444).
const SKILLS = ['internal-review'];
export async function installSkills(sandbox, put = sbxPut(sandbox), from = join(homedir(), '.claude/skills')) {
  for (const name of SKILLS) for (const f of readdirSync(join(from, name), { recursive: true, withFileTypes: true }).filter(e => e.isFile()))
    await put(`/home/agent/.claude/skills/${name}/${relative(join(from, name), join(f.parentPath, f.name))}`, readFileSync(join(f.parentPath, f.name), 'utf8'));
}
const sbxPut = sandbox => (path, text) => new Promise((resolve, reject) => {
  const p = execFile('sbx', ['exec', '-i', sandbox, 'sh', '-c', `mkdir -p "$(dirname ${path})" && cat > ${path}`], { timeout: 60000 }, e => e ? reject(e) : resolve());
  p.stdin.end(text);
});

// A credential file: written owner-only, its content over stdin so it never shows in a command line or a log.
const sbxPutSecret = sandbox => (path, text) => new Promise((resolve, reject) => {
  const p = execFile('sbx', ['exec', '-i', sandbox, 'sh', '-c', `umask 077 && mkdir -p "$(dirname ${path})" && cat > ${path}`], { timeout: 60000 }, e => e ? reject(e) : resolve());
  p.stdin.end(text);
});
const CODEX_AUTH = '/home/agent/.codex/auth.json';
/** W-570: a recycled Codex sandbox keeps its sign-in. `from` reads the old sandbox's auth (held in memory only), `to` writes it into the fresh one. */
export async function carryCodexLogin(from, to) {
  const auth = await from();
  if (!String(auth || '').trim()) return false;
  await to(auth);
  return true;
}

const sbxRead = sandbox => path => run('sbx', ['exec', sandbox, 'cat', path], { timeout: 60000 }).then(r => r.stdout, () => '');

/**
 * A sandbox's baseline for its agent. Claude: the comment hook and its settings entry, standards, board MCP, nudge seen.
 * Codex: standards and the 🤖 rule in AGENTS.md, the review prompt, and the board server in its config.toml.
 */
export async function restoreBaseline(sandbox, agent = 'claude', { put = sbxPut(sandbox), read = sbxRead(sandbox), secret, secrets = gemSecrets, mcpLoad = loadMcp, tools = pinnedTools, standing = allowStanding } = {}) {
  await standing(sandbox);
  if (agent === 'codex') {
    await installStandards(sandbox, put, agent);
    await put(CODEX_CONFIG, withBoardMcpToml(noUpdateCheck(await read(CODEX_CONFIG)), boardMcp(sandbox, { secret })));
    await secrets(sandbox);
    await mcpLoad('sentry', sandbox);
    await tools(sandbox);
    return;
  }
  await put(HOOK_PATH, readFileSync(join(homedir(), '.claude/hooks/require-robot-wrapper.sh'), 'utf8'));
  const cur = await run('sbx', ['exec', sandbox, 'cat', '/home/agent/.claude/settings.json'], { timeout: 60000 }).then(r => JSON.parse(r.stdout), () => ({}));
  await put('/home/agent/.claude/settings.json', JSON.stringify(withBaseline(cur), null, 2) + '\n');
  await installStandards(sandbox, put);
  await installSkills(sandbox, put);
  await installBoardMcp(sandbox);
  await markNudgeSeen(sandbox);
  await secrets(sandbox);
  await tools(sandbox);
}

// W-1055: every sandbox reaches Sentry with Alex's stored read-only token (the global sbx custom secret for sentry.io
// swaps it in for the placeholder), so bin/obs Sentry reads need no AWS request. AWS hosts still need one (obsAccess).
export const STANDING_HOSTS = ['sentry.io'];
const allowStanding = sandbox => run('sbx', ['policy', 'allow', 'network', '--sandbox', sandbox, STANDING_HOSTS.join(',')], { timeout: 60000 });

// built-rails' own script: GraphQL Pro and Sidekiq Pro credentials from the host's bundler config into the sandbox.
const BUILT_RAILS = join(homedir(), 'Code/repos/built-rails-a');
// Codex has no claude.ai connectors: Sentry comes through the sandbox's gateway (registered once with `sbx mcp add`, W-306).
const loadMcp = (name, sandbox) => run('sbx', ['mcp', 'load', name, '--sandbox', sandbox], { timeout: 60000 });
// The image compiles Ruby (MISE_RUBY_COMPILE=true), but a sandbox can't reach ruby-lang.org; a prebuilt one comes from GitHub (W-448).
// Main's pin too: the checkout may be on an older branch than the one a worker builds on (W-451).
// W-781: a fresh VM clone's origin/main can predate the bump (stream-2, 12-03: it read 3.4.12), so the host's main pin is installed too.
// W-1228: the image's apt gh (2.46) asks for Projects (classic) cards, which GitHub now refuses, so gh pr edit fails.
export const SBX_GH = '2.97.0';
export const pinnedToolsFor = hostMain => `cd '${BUILT_RAILS}' && mise use -g gh@${SBX_GH} && MISE_RUBY_COMPILE=false mise install && MISE_RUBY_COMPILE=false mise install "ruby@$(git show origin/main:.ruby-version)"`
  + (/^\d+\.\d+\.\d+$/.test(hostMain || '') ? ` && MISE_RUBY_COMPILE=false mise install ruby@${hostMain}` : '');
export const pinnedToolsCommand = pinnedToolsFor(null);
const hostMainRuby = () => run('git', ['-C', BUILT_RAILS, 'show', 'origin/main:.ruby-version'], { timeout: 30000 }).then(r => r.stdout.trim(), () => null);
const pinnedTools = async sandbox => run('sbx', ['exec', sandbox, 'bash', '-lc', pinnedToolsFor(await hostMainRuby())], { timeout: 900000 });
const gemSecrets = sandbox => run(join(BUILT_RAILS, 'bin/sbx-secrets'), [sandbox], { cwd: BUILT_RAILS, timeout: 120000 });

/** The worker's way onto the board: the factory's sandbox port, with this sandbox's name and token (sbx-workers-on-the-board). */
export function boardMcp(sandbox, { port = 4849, secret = readFileSync(new URL('../data/sandbox-secret', import.meta.url), 'utf8').trim() } = {}) {
  return { url: `http://host.docker.internal:${port}/mcp`, headers: { 'x-sandbox': sandbox, 'x-sandbox-token': sandboxToken(secret, sandbox) } };
}

const CODEX_CONFIG = '/home/agent/.codex/config.toml';
const BOARD_TABLE = /^\[mcp_servers\.(software-factory|"software-factory")(\.[^\]]*)?\]\s*$/;
// The version is pinned; Codex's "Update available" dialog would park the worker at every start.
const noUpdateCheck = (toml = '') => `check_for_update_on_startup = false\n${String(toml).split('\n').filter(l => !/^check_for_update_on_startup\s*=/.test(l)).join('\n')}`;
const NOTICE_TABLE = /^\[notice(\.[^\]]*)?\]\s*$/;
/** A TOML text's lines split into its [notice] tables and everything else. */
const splitNotices = toml => {
  const notices = [], rest = []; let mine = false;
  for (const l of String(toml).split('\n')) { if (/^\s*\[/.test(l)) mine = NOTICE_TABLE.test(l.trim()); (mine ? notices : rest).push(l); }
  return { notices, rest };
};
const firstTable = lines => { const i = lines.findIndex(l => /^\s*\[/.test(l)); return i < 0 ? lines.length : i; };
/**
 * W-739: a recycled Codex sandbox keeps the old one's model and its answered model prompts ([notice] tables), so the fresh
 * kit's older default model doesn't park the worker at "Meet <model>: Try new model / Use existing model". Pure.
 */
export function withModelChoice(toml = '', old = '') {
  const was = splitNotices(old), oldTop = was.rest.slice(0, firstTable(was.rest)), model = oldTop.find(l => /^model\s*=/.test(l));
  if (!model && !was.notices.length) return toml;
  const lines = splitNotices(toml).rest.join('\n').trimEnd().split('\n'), top = firstTable(lines), at = lines.slice(0, top).findIndex(l => /^model\s*=/.test(l));
  if (model) at >= 0 ? (lines[at] = model) : lines.splice(top, 0, model);
  return `${lines.join('\n')}${was.notices.length ? `\n\n${was.notices.join('\n').trimEnd()}` : ''}\n`;
}

/** Codex's config.toml with the software-factory server (and its subtables) replaced by one block; the rest kept. Pure. */
export function withBoardMcpToml(toml = '', { url, headers }) {
  let mine = false;
  const kept = String(toml).split('\n').filter(l => { if (/^\s*\[/.test(l)) mine = BOARD_TABLE.test(l.trim()); return !mine; }).join('\n').trimEnd();
  const q = JSON.stringify; // a JSON string is a valid TOML basic string for these values
  const block = `[mcp_servers.software-factory]\nurl = ${q(url)}\nhttp_headers = { ${Object.entries(headers).map(([k, v]) => `${q(k)} = ${q(v)}`).join(', ')} }\n`;
  return kept ? `${kept}\n\n${block}` : block;
}

export async function installBoardMcp(sandbox, { port = 4849 } = {}) {
  const { url, headers } = boardMcp(sandbox, { port });
  const add = ['claude', 'mcp', 'add', '-s', 'user', '--transport', 'http', 'software-factory', url, ...Object.entries(headers).flatMap(([k, v]) => ['-H', `${k}: ${v}`])];
  const sh = a => a.map(x => `'${x.replace(/'/g, `'\\''`)}'`).join(' ');
  await run('sbx', ['exec', sandbox, 'bash', '-lc', `claude mcp remove -s user software-factory >/dev/null 2>&1; ${sh(add)}`], { timeout: 60000 });
}

const herdr = (...a) => run('herdr', a, { timeout: 30000 });
const atShell = async worker => !(await herdr('pane', 'process-info', '--pane', worker.ref)).stdout.includes('bridge.mjs');
/** The key that moves a quit along: Esc out of Codex's Agent command center, Exit in Claude's "Background work is running" dialog, Enter when the quit command sits unsent in the input box (W-326), else null. */
export function exitChoice(screen, quit) {
  const m = /Background work is running[\s\S]*?(\d)\.\s*Exit and stop tasks/.exec(String(screen));
  if (m) return m[1];
  // W-652: Codex's rate-limit nudge sits over the prompt and swallows the quit; keep the model, and say nothing permanent.
  const k = /Approaching rate limits[\s\S]*?(\d)\.\s*Keep current model\s*$/m.exec(String(screen));
  if (k) return k[1];
  // Codex's Agent command center covers the prompt; its footer offers "esc back" (W-652, 12-16).
  if (/Agent command center[\s\S]*esc back\s.*enter open/i.test(String(screen))) return 'esc';
  const typed = quit ? String(screen).split('\n').map(l => /^\s*[›❯>]\s*(\S.*)$/.exec(l)?.[1].trim()).filter(Boolean) : [];
  if (typed.includes(quit)) return 'enter';
  // A dropped Enter plus a retype leaves "/quitquit" or "/quit/quit" in the box (W-652, 12-07 22:38Z): clear it and type the quit again.
  if (!quit) return null;
  const word = quit.replace(/^\//, ''), merged = new RegExp(`^/${word}(/?${word})+$`);
  return typed.some(t => merged.test(t)) ? 'retype' : null;
}

/** An agent idle at an empty prompt (Codex shows its placeholder there): a quit typed while it was still booting was dropped (W-652). Pure. */
export const idlePrompt = screen => String(screen).split('\n').some(l => /^\s*[›❯>]\s*(Ask Codex to do anything)?\s*$/.test(l));

let lastScreen = '';
/** What a pane that wouldn't quit showed, for the failure notice (W-652). */
export const stuckScreen = screen => String(screen).split('\n').map(l => l.trim()).filter(Boolean).slice(-6).join(' / ').slice(0, 400);
/** Quit the worker's agent and wait for its pane's shell; false when it didn't exit within a minute. */
async function exitAgent(worker, canExit = () => true) {
  const quit = QUIT[worker.agent] || QUIT.claude;
  const screenOf = () => herdr('pane', 'read', worker.ref, '--source', 'visible').then(r => r.stdout, () => '');
  const submitQuit = async () => {
    if (canExit()) { await herdr('pane', 'send-keys', worker.ref, 'enter'); return true; }
    if (exitChoice(await screenOf(), quit) === 'enter') await herdr('pane', 'send-keys', worker.ref, 'ctrl+u');
    return false;
  };
  // Codex drops an Enter that lands in the same burst as the text, so let the text settle first.
  await herdr('pane', 'send-text', worker.ref, quit);
  await pause(500);
  if (!(await submitQuit())) return false;
  for (let i = 0; i < 20 && !(await atShell(worker)); i++) {
    await pause(3000);
    // Callers exit only between jobs, so the tasks it stops are a finished job's leftovers (Alex, TB-158 a).
    const screen = await screenOf();
    if (!canExit()) {
      if (exitChoice(screen, quit) === 'enter') await herdr('pane', 'send-keys', worker.ref, 'ctrl+u');
      return false;
    }
    const key = exitChoice(screen, quit);
    if (key && key !== 'retype') await herdr('pane', 'send-keys', worker.ref, key);
    // A dialog, a still-booting agent or a merged retype ate the quit, so the box is cleared and the quit typed again.
    if (key === 'retype' || (key && /Approaching rate limits/.test(screen)) || (!key && i % 4 === 3 && idlePrompt(screen))) {
      await pause(1000);
      if (!canExit()) return false;
      await herdr('pane', 'send-keys', worker.ref, 'ctrl+u');
      await herdr('pane', 'send-text', worker.ref, quit);
      await pause(500);
      if (!(await submitQuit())) return false;
    }
  }
  if (await atShell(worker)) return true;
  lastScreen = await screenOf();
  return false;
}

// A record's model and effort (deep-model, Alex 11-11) live in the sandbox agent's own config, read at start; the
// plugin's launch line is shared by every stream. Unset keys mean the agent's defaults.
// ponytail: a model or effort Alex set by hand in a sandbox is overwritten; keep the original aside if he ever does.
const CLAUDE_SETTINGS = '/home/agent/.claude/settings.json';
export function claudeTuned(text, { model = null, effort = null }) {
  const s = JSON.parse(text || '{}');
  delete s.model; delete s.effortLevel;
  return JSON.stringify({ ...s, ...(model ? { model } : {}), ...(effort ? { effortLevel: effort } : {}) }, null, 2);
}
export function codexTuned(text, { model = null, effort = null }) {
  const top = (l, i, all) => !all.slice(0, i).some(x => /^\[/.test(x)), drop = re => (l, i, all) => !(re.test(l) && top(l, i, all));
  const rest = text.split('\n').filter(drop(/^model_reasoning_effort\s*=/)).filter(model ? drop(/^model\s*=/) : () => true).join('\n');
  return [...(model ? [`model = "${model}"`] : []), ...(effort ? [`model_reasoning_effort = "${effort}"`] : []), rest].join('\n');
}
async function tune(worker, want) {
  const codex = worker.agent === 'codex', path = codex ? CODEX_CONFIG : CLAUDE_SETTINGS;
  const cur = await run('sbx', ['exec', worker.sandbox, 'cat', path], { timeout: 60000 }).then(r => r.stdout);
  const next = codex ? codexTuned(cur, want) : claudeTuned(cur, want);
  if (next !== cur) await sbxPut(worker.sandbox)(path, next);
}

export function codexFooter(screen) {
  const matches = [...String(screen).matchAll(/^[ \t]*(gpt-[\w.-]+)[ \t]+(xhigh|high|medium|low|minimal|none)[ \t]+·[ \t]+[~/]/gim)];
  const match = matches.at(-1);
  return match ? { model: match[1].toLowerCase(), effort: match[2].toLowerCase() } : null;
}

/** A fresh agent session in the same sandbox: its disk, repo and installed board MCP stay; its context doesn't. `want` sets its model and effort. */
export async function restart(worker, want = null, canRestart = () => true) {
  const shell = await atShell(worker), release = shell ? () => {} : holdAwake(worker.sandbox);
  try { return await relaunch(worker, want, canRestart, shell); } finally { release(); }
}
/** An open session across the quit and relaunch: without one sbx auto-stops the sandbox after 30 s, and it may never start again (W-652). */
export function holdAwake(sandbox, start = spawn) {
  const child = start('sbx', ['exec', sandbox, 'sleep', '600'], { stdio: 'ignore' });
  child.on('error', () => {});
  return () => child.kill();
}
async function relaunch(worker, want, canRestart, shell) {
  const line = await bridgeLine(worker);
  if (!canRestart()) return { ok: false, detail: 'the stream is no longer free for a retune' };
  if (!shell && !(await exitAgent(worker, canRestart))) return { ok: false, detail: canRestart() ? `the agent did not exit; its pane shows: ${stuckScreen(lastScreen) || '(nothing read)'}` : 'the stream is no longer free for a retune' };
  if (worker.agent !== 'codex') await markNudgeSeen(worker.sandbox).catch(() => {}); // the unblocker rule still covers the dialog if this fails
  if (want) try { await tune(worker, want); } catch (e) { return { ok: false, detail: `couldn't set model/effort: ${e.message}` }; }
  await herdr('pane', 'run', worker.ref, line);
  for (let i = 0; i < 20; i++) {
    await pause(3000);
    if (await atShell(worker)) continue;
    // Running isn't started: an agent can die at bootstrap seconds in (stream-2's Codex, 11-11), so it must still be up 20 s later.
    await pause(20000);
    if (!(await atShell(worker))) {
      if (worker.agent === 'codex' && want && (want.model || want.effort)) {
        for (let attempt = 0; attempt < 5; attempt++) {
          const screen = await herdr('pane', 'read', worker.ref, '--source', 'visible').then(r => r.stdout, () => '');
          const actual = codexFooter(screen);
          if (actual) {
            if ((!want.model || actual.model === want.model) && (!want.effort || actual.effort === want.effort)) return { ok: true, actual, detail: `fresh session in ${worker.sandbox} (observed ${actual.model} ${actual.effort})` };
            return { ok: false, detail: `worker shows ${actual.model} ${actual.effort}; expected ${want.model || 'default'} ${want.effort || 'default'}` };
          }
          await pause(3000);
        }
        return { ok: false, detail: 'the fresh Codex worker has no visible model and effort yet' };
      }
      return { ok: true, detail: `fresh session in ${worker.sandbox}${want ? ` (model ${want.model || 'default'}, effort ${want.effort || 'default'})` : ''}` };
    }
    const screen = (await herdr('pane', 'read', worker.ref, '--source', 'recent-unwrapped', '--lines', '6').catch(() => ({ stdout: '' }))).stdout;
    return { ok: false, detail: `the agent started, then exited: ${screen.split('\n').filter(l => /error|exited/i.test(l)).slice(-2).join(' ').slice(0, 300) || 'no error shown'}` };
  }
  return { ok: false, detail: `no agent running in ${worker.sandbox} a minute after the restart` };
}

/** Start a stopped sandbox ahead of the bridge, whose own `sbx exec` gives up at 120 s; a cold start took 82 s on 12-01 (W-707). */
export const warm = sandbox => run('sbx', ['exec', sandbox, 'true'], { timeout: 600000 });

// Creating from the template and running its setup takes minutes: one 10 s look at whether the sandbox runs its agent.
const agentUp = async worker => {
  await pause(10000);
  const { stdout } = await run('sbx', ['ls', '--json'], { timeout: 20000 }).catch(() => ({ stdout: '' }));
  return listsRunning(stdout, worker.sandbox) && !(await atShell(worker));
};
/** Whether `sbx ls --json` shows the sandbox running; the table's status column changes form across sbx versions (W-720: "● running"). */
export const listsRunning = (json, sandbox) => { try { return JSON.parse(json).some(b => b.name === sandbox && b.status === 'running'); } catch { return false; } };

/** A sandbox's status and creation time from `sbx ls --json`, or null when it isn't listed. */
export const boxIn = (json, sandbox) => { const b = JSON.parse(json).find(x => x.name === sandbox); return b ? { status: b.status, createdAt: b.created_at } : null; };
export const boxState = async sandbox => boxIn((await run('sbx', ['ls', '--json'], { timeout: 20000 })).stdout, sandbox);

/** After `factory.mjs up` reconnects a worker (its sandbox reused or created fresh): restore the baseline, then restart the agent so it loads it (W-706). */
export async function settleReconnected(worker) {
  for (let i = 0; i < 120; i++) {
    if (!(await agentUp(worker))) {
      // The bridge gave up and left the pane at its shell (W-707: its 120 s `sbx exec` limit on a cold start): don't wait 20 min.
      if (await atShell(worker).catch(() => false)) return { ok: false, detail: `the bridge exited without starting the agent: ${stuckScreen((await herdr('pane', 'read', worker.ref, '--source', 'recent-unwrapped', '--lines', '6').catch(() => ({ stdout: '' }))).stdout) || 'nothing shown'}` };
      continue;
    }
    const hook = await restoreBaseline(worker.sandbox, worker.agent).then(() => 'baseline restored', e => `baseline NOT restored: ${e.message}`);
    const fresh = await restart(worker).catch(e => ({ ok: false, detail: e.message }));
    return { ok: fresh.ok, detail: `${hook}; ${fresh.ok ? 'agent restarted to load its board tools' : `agent NOT restarted: ${fresh.detail}`}` };
  }
  return { ok: false, detail: `${worker.sandbox} not running with an agent after 20 minutes` };
}

/** Exit the agent, remove the sandbox, then the plugin's bridge recreates it (same name, template and kit) in the same pane. */
/** W-1229/W-1232: the plugin agent kind a worker's agent runs as; the built-sbx template ships only Claude, so Codex is the custom kind that installs it. */
export const pluginKind = agent => agent === 'codex' ? 'codex-built' : 'claude-code';

export async function recycle(worker, log = () => {}, stateDir = STATE) {
  // A stream switched between Claude and Codex comes back up as its configured agent.
  const { getPaneEntry, updatePaneEntry } = await plugin('state.mjs'), kind = pluginKind(worker.agent);
  if (!(await atShell(worker)) && !(await exitAgent(worker))) return { ok: false, detail: `the agent did not exit; nothing removed; its pane shows: ${stuckScreen(lastScreen) || '(nothing read)'}` };
  // The old sandbox's own Codex sign-in, kept in memory across the rebuild (W-570).
  const codexAuth = worker.agent === 'codex' ? await sbxRead(worker.sandbox)(CODEX_AUTH) : '';
  const codexConfig = worker.agent === 'codex' ? await sbxRead(worker.sandbox)(CODEX_CONFIG) : '';
  if (getPaneEntry(stateDir, worker.ref) && getPaneEntry(stateDir, worker.ref).agentKind !== kind) { updatePaneEntry(stateDir, worker.ref, { agentKind: kind }); log(`recycle ${worker.label}: its sandbox agent becomes ${kind}`); }
  const line = await bridgeLine(worker, stateDir);
  log(`recycle ${worker.label}: agent exited; removing ${worker.sandbox}`);
  await run('sbx', ['rm', '--force', worker.sandbox], { timeout: 300000 });
  await herdr('pane', 'run', worker.ref, line);
  log(`recycle ${worker.label}: recreating ${worker.sandbox}`);
  for (let i = 0; i < 120; i++) {
    if (await agentUp(worker)) {
      // The fresh VM has no ~/.claude of Alex's; the running session picks the hook up from its settings file.
      const hook = await restoreBaseline(worker.sandbox, worker.agent).then(() => 'baseline restored', e => `baseline NOT restored: ${e.message}`);
      if (codexConfig) await sbxPut(worker.sandbox)(CODEX_CONFIG, withModelChoice(await sbxRead(worker.sandbox)(CODEX_CONFIG), codexConfig)).catch(e => log(`recycle ${worker.label}: model choice not carried: ${e.message}`));
      // A fresh VM has no Codex login: the old sandbox's carries over; without one, Alex signs it in (the login check raises it).
      // A fresh Codex sandbox signs in through sbx's proxy (the host's ChatGPT OAuth, W-1229), so there is nothing to carry.
      if (worker.agent === 'codex' && codexAuth) await carryCodexLogin(async () => codexAuth, auth => sbxPutSecret(worker.sandbox)(CODEX_AUTH, auth)).catch(() => false);
      // ...but its MCP servers and skills only at start, and this one started before the baseline went in (W-444).
      const fresh = await restart(worker).catch(e => ({ ok: false, detail: e.message }));
      return { ok: true, detail: `${worker.sandbox} recreated; ${hook}; ${fresh.ok ? 'agent restarted to load its board tools and skills' : `agent NOT restarted, so it has no board tools until its next restart: ${fresh.detail}`}` };
    }
  }
  return { ok: false, detail: `${worker.sandbox} not running with an agent after 20 minutes` };
}

// W-420: read-only AWS for one sandbox, run only after Alex approves on the dashboard. The script comes from built-rails
// origin/main (not the shared checkout's branch), runs with --name only (never --session), and the egress rule is scoped
// to that sandbox. ponytail: the rule outlives the one-hour token; remove it on expiry if open AWS egress ever matters.
export const obsAccess = profile => ({
  profile,
  script: async () => {
    await run('git', ['-C', BUILT_RAILS, 'fetch', '-q', 'origin', 'main'], { timeout: 60000 }).catch(() => {});
    return (await run('git', ['-C', BUILT_RAILS, 'show', 'origin/main:bin/sbx-obs-creds'], { timeout: 20000 })).stdout;
  },
  creds: (sandbox, script) => new Promise((resolve, reject) => {
    const p = execFile('bash', ['-s', '--', '--name', sandbox], { cwd: BUILT_RAILS, timeout: 120000, env: { ...process.env, ...(profile ? { AWS_PROFILE: profile } : {}) } }, (e, out, err) => e ? reject(new Error((err || e.message).trim().split('\n').slice(0, 4).join(' '))) : resolve());
    p.stdin.end(script);
  }),
  allow: (sandbox, hosts) => run('sbx', ['policy', 'allow', 'network', '--sandbox', sandbox, hosts.join(',')], { timeout: 60000 }),
});

// W-561: a finished job's tokens, read inside its worker's sandbox. The script goes inline, so a full disk can't stop it.
const USAGE_PY = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'usage.py'));
export async function readUsage(sandbox, kind, windows) {
  const cmd = `python3 -c "$(echo ${USAGE_PY.toString('base64')} | base64 -d)" ${kind} '${JSON.stringify(windows)}'`;
  const { stdout } = await run('sbx', ['exec', sandbox, 'bash', '-lc', cmd], { timeout: 120000, maxBuffer: 1 << 22 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}
