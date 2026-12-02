#!/usr/bin/env node
// Put a brief (and any context files) in front of an sbx worker (W-736): its sandbox can't see ~/Code/plans or the host checkout.
//   node bin/brief.mjs "sbx: <stream>" <file> [more files]   copies each into the worker's /tmp/briefs and prints the paths it reads
import fs from 'node:fs';
import path from 'node:path';
import { list, copyIn } from '../fleet/herdr.mjs';

const [label, ...files] = process.argv.slice(2);
if (!label || !files.length) { console.error('usage: node bin/brief.mjs "sbx: <stream>" <file> [more files]'); process.exit(2); }
const missing = files.filter(f => !fs.existsSync(f));
if (missing.length) { console.error(`not found on the host: ${missing.join(', ')}`); process.exit(1); }
const fleet = await list();
const agent = [...fleet.units.map(u => u.worker), ...fleet.others].find(a => a?.label === label);
if (!agent) { console.error(`no pane labelled "${label}"`); process.exit(1); }
try {
  const paths = await copyIn(agent, files.map(f => path.resolve(f)));
  console.log(`In ${agent.sandbox}:\n${paths.join('\n')}\nPrompt: herdr agent prompt "${label}" "Supervisor brief: read ${paths[0]} and execute it now"`);
} catch (e) { console.error(`copy into ${agent.sandbox} failed (sbx answers slowly when sandboxd is busy; run it again once): ${e.stderr || e.message}`); process.exit(1); }
