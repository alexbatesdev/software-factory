// Phase 6 (Alex 12-07, toggle "Routines"): cron-style routines. Each due occurrence becomes one ready record; support goes
// first through queueOrder, as for any record, since routines are priority 4.
import { TERMINAL } from './work.mjs';

const pad = n => String(n).padStart(2, '0');

/** The latest occurrence at or before now, as an ISO string: monthly on `day` (1 to 28) at `hour` UTC. */
export function lastOccurrence(schedule, now) {
  const t = new Date(now), at = (y, m) => new Date(Date.UTC(y, m, schedule.day, schedule.hour || 0));
  const here = at(t.getUTCFullYear(), t.getUTCMonth());
  return (here <= t ? here : at(t.getUTCFullYear(), t.getUTCMonth() - 1)).toISOString();
}

/**
 * @param routines config.routines: {name: {schedule: {day, hour}, title, objective, repo, kind, branch, effort}}
 * @param since when the toggle was turned on: occurrences before it never run, so flipping it mid-month starts nothing
 * @returns {create} for the next record, or {reason} why none
 */
export function routinePlan(works, routines, now, since) {
  const reasons = [];
  for (const [name, r] of Object.entries(routines || {})) {
    if (name.startsWith('_')) continue;
    const occurrence = lastOccurrence(r.schedule, now);
    if (since && occurrence < since) { reasons.push(`${name}: next run after ${occurrence}`); continue; }
    const runs = works.filter(w => w.source?.routine?.name === name);
    // Counting closed runs too: a cancelled or finished occurrence never comes back.
    if (runs.some(w => w.source.routine.occurrence >= occurrence)) { reasons.push(`${name}: ${occurrence} already has a run`); continue; }
    // Missed occurrences coalesce: only the latest runs, and none while the last is open.
    const open = runs.find(w => !TERMINAL.includes(w.phase));
    if (open) { reasons.push(`${name}: ${open.id} still open`); continue; }
    const month = occurrence.slice(0, 7);
    return { name, create: {
      title: `${r.title} (${month})`, objective: r.objective, kind: r.kind || 'research', repo: r.repo || null, phase: 'ready', priority: 4,
      ...(r.branch && { links: { branch: r.branch.replace('<month>', month) } }), ...(r.effort && { effort: r.effort }),
      source: { type: 'agent', by: 'factory (routine)', routine: { name, occurrence } },
    } };
  }
  return { reason: reasons.join('; ') || 'no routines configured' };
}
