// Back up the factory (decision log + retained artifacts) to a folder, and check a backup restores.
//   node bin/backup.mjs                 → backup into config.backup.root/<date>, then verify it
//   node bin/backup.mjs --verify <dir>  → replay the copy and check every retained file's hash
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore } from '../core/store.mjs';

/** Where and how often the server backs up, or null when config turns backups off. */
export function backupPlan(config, home = homedir()) {
  const b = config.backup || {};
  if (b.enabled === false) return null;
  return { root: (b.root || '~/Code/factory-backups').replace(/^~/, home), everyMs: (b.everyHours || 6) * 3600000, keep: b.keep || 14 };
}

/** A consistent copy of the live db (VACUUM INTO is safe while the server writes) plus the artifact files. */
export function backup({ db, root, to }) {
  mkdirSync(to, { recursive: true });
  rmSync(join(to, 'factory.db'), { force: true });
  const src = new DatabaseSync(db);
  try { src.exec(`VACUUM INTO '${join(to, 'factory.db').replaceAll("'", "''")}'`); } finally { src.close(); }
  if (existsSync(root)) cpSync(root, join(to, 'artifacts'), { recursive: true, force: false, errorOnExist: false });
  return to;
}

/** Replays the copied log and re-hashes each retained artifact. */
export function verifyBackup(dir) {
  const store = openStore(join(dir, 'factory.db'));
  const retained = Object.values(store.state.artifacts || {}).filter(a => a.status === 'retained'), problems = [];
  for (const a of retained) {
    const p = join(dir, 'artifacts', a.sha256.slice(0, 2), a.sha256);
    if (!existsSync(p)) { problems.push(`${a.key}: missing`); continue; }
    if (createHash('sha256').update(readFileSync(p)).digest('hex') !== a.sha256) problems.push(`${a.key}: hash mismatch`);
  }
  return { events: store.rows().length, artifacts: retained.length, problems };
}

/** verifyBackup in a child process: the replay takes minutes, and the server's loops must keep running meanwhile (W-1287). */
export const verifyApart = dir => new Promise((resolve, reject) => execFile(process.execPath, [fileURLToPath(import.meta.url), '--verify', dir], { maxBuffer: 1 << 20 },
  (e, out) => { try { const { dir: _, ...r } = JSON.parse(out); resolve(r); } catch { reject(e || new Error(`backup verify printed nothing for ${dir}`)); } }));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
  const config = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
  const v = process.argv.indexOf('--verify');
  const dir = v > 0 ? process.argv[v + 1] : backup({ db: join(ROOT, 'data/factory.db'), root: join(ROOT, 'data/artifacts'),
    to: join(backupPlan({ backup: { ...config.backup, enabled: true } }).root, new Date().toISOString().slice(0, 10)) });
  const r = verifyBackup(dir);
  console.log(JSON.stringify({ dir, ...r }));
  process.exit(r.problems.length ? 1 : 0);
}
