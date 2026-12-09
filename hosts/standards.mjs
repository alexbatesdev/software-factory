// Benny's Definition of Done and "What Would Benny Do?" (Alex, 11-09): the source stays in ~/Documents; the factory
// mirrors it where host seats read it, and restoreBaseline copies the mirror into each sandbox.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const STANDARDS = ['DEFINITION_OF_DONE.md', 'WWBD.md'];
// The Codex worker's internal-review prompt (no subagents in Codex): written here by hand, copied into codex sandboxes.
export const CODEX_REVIEW = 'internal-review-codex.md';
export const SOURCE = join(homedir(), 'Documents'), MIRROR = join(homedir(), 'Code/plans/standards'), IN_SANDBOX = '/home/agent/standards';

/** Copy each document whose text differs; returns the names it wrote. */
export function syncStandards(src = SOURCE, dst = MIRROR) {
  mkdirSync(dst, { recursive: true });
  return STANDARDS.filter(name => {
    const text = readFileSync(join(src, name), 'utf8'), to = join(dst, name);
    if (existsSync(to) && readFileSync(to, 'utf8') === text) return false;
    writeFileSync(to, text);
    return true;
  });
}

/** The sandbox user's ~/.claude/CLAUDE.md: both documents inlined (an @-import can park a session at an approval dialog). */
export function standardsClaudeMd(dir = MIRROR) {
  return `# Team standards\n\nWritten by the software factory from Benny's documents; it is replaced at every sandbox restore, so don't edit it here. The Definition of Done is the bar for finishing any task: close with its exit report. Before asking your supervisor a question, check "What Would Benny Do?": if a passage settles it, act and name the passage.\n\n`
    + STANDARDS.map(name => readFileSync(join(dir, name), 'utf8').trim()).join('\n\n---\n\n') + '\n';
}

/** W-892: the factory lead hears about a failed scheduled skill sync once per script, error and day. Null when already told. */
export function skillSyncNotice(messages, script, error, today, to) {
  const line = String(error).split('\n').find(Boolean) || 'unknown error', key = `${script}/${today}/${line.slice(0, 120)}`;
  if (Object.values(messages).some(m => m.about?.skillSync === key)) return null;
  return { kind: 'message', payload: { to, about: { skillSync: key }, text: `[software factory, automated, not Alex] The hourly skill sync ${script} failed: ${line}. Seats keep running on the skills they have; file a factory record for the factory developer if it repeats.` } };
}
