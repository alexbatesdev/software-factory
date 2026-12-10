import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const SCRIPT = fileURLToPath(new URL('../bin/job-worktree.sh', import.meta.url));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();

function sandbox(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'spamton-job-worktree-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git'), seed = join(dir, 'seed'), clone = join(dir, 'clone');
  git(dir, 'init', '-q', '--bare', origin); git(dir, 'init', '-q', '-b', 'main', seed);
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
  git(seed, 'push', '-q', origin, 'main', 'main:production', 'main:alex/pr');
  git(dir, 'clone', '-q', origin, clone); git(clone, 'checkout', '-q', '-b', 'production', '--track', 'origin/production');
  const sha = git(clone, 'rev-parse', 'HEAD');
  return { dir, clone, sha, config: () => readFileSync(join(clone, '.git', 'config'), 'utf8') };
}
const setup = (cwd, args, env = {}) => spawnSync('sh', [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', ...env } });

test("a job worktree is made beside the clone, detached at the brief's head, and the clone's branches and upstreams are untouched (W-1018: W-981 R4)", t => {
  const s = sandbox(t), before = s.config();
  const r = setup(s.clone, ['w981-r4', s.sha, 'alex/pr']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), join(s.dir, 'w981-r4'));
  assert.equal(git(join(s.dir, 'w981-r4'), 'rev-parse', 'HEAD'), s.sha);
  assert.equal(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: join(s.dir, 'w981-r4') }).status, 1, 'detached');
  assert.equal(s.config(), before);
  assert.equal(git(s.clone, 'rev-parse', '--abbrev-ref', 'production@{upstream}'), 'origin/production');
});

test("a setup that fails part way leaves no worktree and puts back an upstream changed during it", t => {
  const s = sandbox(t), before = s.config();
  const shim = join(s.dir, 'bin'); execFileSync('mkdir', [shim]);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(shim, 'git'), `#!/bin/sh\ncase " $* " in *" fetch "*) ${real} -C "${s.clone}" branch -q --set-upstream-to=origin/alex/pr production; exit 1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const r = setup(s.clone, ['w981-r4', s.sha, 'alex/pr'], { PATH: `${shim}:${process.env.PATH}` });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /restored/);
  assert.equal(s.config(), before);
  assert.ok(!existsSync(join(s.dir, 'w981-r4')));
  assert.notEqual(setup(s.clone, ['w981-r4', 'f'.repeat(40)]).status, 0, 'an unfetched head is refused');
  assert.notEqual(setup(s.clone, ['../escape', s.sha]).status, 0, 'a path is refused');
  assert.equal(s.config(), before);
});
