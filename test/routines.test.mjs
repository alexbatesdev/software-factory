import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { routinePlan, lastOccurrence } from '../core/routines.mjs';
import { openStore } from '../core/store.mjs';
import { canTake } from '../core/dispatch.mjs';

const config = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const R = { m: { schedule: { day: 1, hour: 6 }, title: 'Monthly run', objective: 'Do it.', repo: 'built-rails', branch: 'alex/test-quality/mutation-gaps-<month>' } };
const run = (occurrence, phase) => ({ id: 'W-1', phase, source: { routine: { name: 'm', occurrence } } });

test('a monthly routine is due from its day and hour UTC, and the latest occurrence is the one that counts', () => {
  assert.equal(lastOccurrence({ day: 1, hour: 6 }, '2026-12-01T05:59:00Z'), '2026-11-01T06:00:00.000Z');
  assert.equal(lastOccurrence({ day: 1, hour: 6 }, '2026-12-01T06:00:00Z'), '2026-12-01T06:00:00.000Z');
  assert.equal(lastOccurrence({ day: 15, hour: 0 }, '2026-01-10T00:00:00Z'), '2025-12-15T00:00:00.000Z');
});

test('each occurrence runs once, even after its run is cancelled or done', () => {
  const now = '2026-12-02T00:00:00Z';
  const { create } = routinePlan([], R, now);
  assert.deepEqual([create.title, create.phase, create.priority, create.links.branch, create.source.routine], ['Monthly run (2026-12)', 'ready', 4, 'alex/test-quality/mutation-gaps-2026-12', { name: 'm', occurrence: '2026-12-01T06:00:00.000Z' }]);
  for (const phase of ['ready', 'done', 'cancelled']) assert.match(routinePlan([run('2026-12-01T06:00:00.000Z', phase)], R, now).reason, /already has a run/);
});

test('missed months coalesce into one run of the latest, and none starts while the last is still open', () => {
  assert.equal(routinePlan([run('2026-09-01T06:00:00.000Z', 'done')], R, '2026-12-20T00:00:00Z').create.source.routine.occurrence, '2026-12-01T06:00:00.000Z');
  assert.match(routinePlan([run('2026-11-01T06:00:00.000Z', 'implementation')], R, '2026-12-20T00:00:00Z').reason, /W-1 still open/);
});

test('turning routines on mid-month starts nothing until the next occurrence', () => {
  assert.match(routinePlan([], R, '2026-12-10T00:00:00Z', '2026-12-09T12:00:00Z').reason, /next run after/);
  assert.ok(routinePlan([], R, '2027-01-01T06:00:00Z', '2026-12-09T12:00:00Z').create);
});

test('the configured mutation run is created ready, routes to the host stream, and queues behind support work at priority 4', () => {
  const { create } = routinePlan([], config.routines, '2027-01-02T00:00:00Z');
  const store = openStore(':memory:', { supervisors: [] });
  const { id } = store.append({ kind: 'create', payload: create }, { by: 'factory (routine)', now: '2027-01-02T00:00:00Z' });
  const w = store.state.work[id];
  assert.deepEqual([w.phase, w.kind, w.priority, w.effort, w.source.routine.name], ['ready', 'research', 4, 'medium', 'mutation-monthly']);
  assert.ok(canTake(w, 'sup: host', config.routing.supervisors) && !canTake(w, 'sup: stream-1', config.routing.supervisors));
});
