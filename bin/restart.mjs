#!/usr/bin/env node
// The factory's own restart, run detached by the live server once its queued restart is due (core/restart.mjs).
// Checks the new code first and never stops the server if a check fails: node --check on every file, then a replay of a DB snapshot.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { replayCheck } from '../core/store.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.FACTORY_DB || join(ROOT, 'data/factory.db');
const PORT = Number(process.env.FACTORY_PORT || 4848);
const LOG = join(dirname(DB), 'restart.log');
const log = line => appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
const sh = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8' }).trim();
const fail = why => { log(`NOT RESTARTED: ${why}`); process.exit(1); };
const pause = ms => new Promise(r => setTimeout(r, ms));

for (const f of sh('git', ['ls-files', '*.mjs']).split('\n')) if (spawnSync(process.execPath, ['--check', f], { cwd: ROOT }).status !== 0) fail(`node --check failed on ${f}`);
const snap = join(tmpdir(), `spamton-factory-snap-${process.pid}.db`);
try {
  sh('sqlite3', [DB, `.backup '${snap}'`]);
  const supervisors = Object.keys(JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')).routing.supervisors);
  const r = replayCheck(snap, { supervisors });
  if (!r.ok) fail(`the DB doesn't replay under this code (event ${r.seq}: ${r.error})`);
} finally { rmSync(snap, { force: true }); }

const loading = sh('git', ['rev-parse', '--short', 'HEAD']);
const pid = spawnSync('lsof', ['-ti', `tcp:${PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout.trim();
if (pid) process.kill(Number(pid), 'SIGINT');
for (let i = 0; i < 30 && spawnSync('lsof', ['-ti', `tcp:${PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout.trim(); i++) await pause(1000);
spawnSync(process.execPath, [join(ROOT, 'bin/factory.mjs'), 'up'], { cwd: ROOT, stdio: 'ignore' });
for (let i = 0; i < 60; i++) {
  if (await fetch(`http://127.0.0.1:${PORT}/api/whoami`, { headers: { 'x-factory': '1' } }).then(r => r.ok, () => false)) { log(`up on ${loading}`); process.exit(0); }
  await pause(5000);
}
fail(`stopped the server but it isn't answering on ${PORT} after 5 minutes: run node bin/factory.mjs up`);
