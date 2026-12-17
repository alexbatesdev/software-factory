#!/usr/bin/env node
// Put a brief (and any context files) in front of an sbx worker (W-736): its sandbox can't see ~/Code/plans or the host checkout.
//   node bin/brief.mjs "sbx: <stream>" <file> [more files]   copies each into the worker's /tmp/briefs and prints the paths it reads
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { list, copyIn } from '../fleet/herdr.mjs';
import { PR_EDIT_RULE, QUESTION_RULE } from '../core/agents.mjs';

// W-1018: every brief brings the job-worktree script, so a worker never improvises setup in its clone.
const SETUP = fileURLToPath(new URL('./job-worktree.sh', import.meta.url));
export const promptText = (brief, setup) => `Supervisor brief: read ${brief} and execute it now. Make any job worktree with sh ${setup} <name> <sha> [branch], and push with git push origin HEAD:<branch>; never change a branch or upstream in the clone. ${QUESTION_RULE} ${PR_EDIT_RULE}`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [label, ...files] = process.argv.slice(2);
  if (!label || !files.length) { console.error('usage: node bin/brief.mjs "sbx: <stream>" <file> [more files]'); process.exit(2); }
  const missing = files.filter(f => !fs.existsSync(f));
  if (missing.length) { console.error(`not found on the host: ${missing.join(', ')}`); process.exit(1); }
  const fleet = await list();
  const agent = [...fleet.units.map(u => u.worker), ...fleet.others].find(a => a?.label === label);
  if (!agent) { console.error(`no pane labelled "${label}"`); process.exit(1); }
  try {
    const paths = await copyIn(agent, [...files.map(f => path.resolve(f)), SETUP]);
    console.log(`In ${agent.sandbox}:\n${paths.join('\n')}\nPrompt: herdr agent prompt "${label}" "${promptText(paths[0], paths.at(-1))}"`);
  } catch (e) { console.error(`copy into ${agent.sandbox} failed (sbx answers slowly when sandboxd is busy; run it again once): ${e.stderr || e.message}`); process.exit(1); }
}
