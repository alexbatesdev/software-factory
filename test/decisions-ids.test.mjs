import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../core/store.mjs';
import { QUESTION_ID, DECISION_ID } from '../core/questions.mjs';
import { readTool } from '../mcp/server.mjs';
import { commandsFor } from '../core/actions.mjs';

test("Alex's decisions are DQ-n from the cutoff on, numbered on from TB-n, and both series resolve everywhere (W-683)", () => {
  const store = openStore(':memory:', { supervisors: [] });
  const ask = (title, now) => store.append({ kind: 'ask', payload: { title, options: [{ key: 'a', text: 'a' }] } }, { now, by: 'sup: s' }).id
    ?? Object.keys(store.state.questions).at(-1);
  ask('old', '2026-12-04T19:00:00.000Z');
  ask('new', '2026-12-04T20:30:00.000Z');
  assert.deepEqual(Object.keys(store.state.questions), ['TB-1', 'DQ-2'], 'one counter: no number names two questions');
  for (const id of ['TB-1', 'DQ-2']) {
    assert.ok(QUESTION_ID.test(id) && DECISION_ID.test(id), id);
    assert.equal(readTool(store.state, 'read', { question: id }).id, id);
  }
  assert.ok(QUESTION_ID.test('SO-3') && !DECISION_ID.test('SO-3'), 'a sign-off is a question, not a decision');
  store.append({ kind: 'answer', target: 'DQ-2', payload: { choice: 'a' } }, { now: '2026-12-04T20:31:00.000Z', by: 'local-head' });
  assert.equal(store.state.questions['DQ-2'].status, 'answered');
  assert.doesNotThrow(() => commandsFor('progress', { work: 'W-1', assignmentId: 'R1', stage: 'blocked', waitingOn: 'DQ-2' }), 'a DQ-n wait needs no actor, like TB-n');
  assert.throws(() => commandsFor('progress', { work: 'W-1', assignmentId: 'R1', stage: 'blocked', waitingOn: 'XX-2' }), /actor/);
});
