import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../core/store.mjs';
import { optionsOf } from '../core/questions.mjs';

const strings = ['(a) Add open-position boost', '(c) Narrower: only titles', 'Leave it'];

test('an ask filed with plain-string options stores them as keyed options, taking "(x)" or else the place (W-1054: DQ-363, DQ-366)', () => {
  const s = openStore(':memory:');
  s.appendAll([{ kind: 'ask', payload: { title: 'Q', options: strings, recommend: 'a' } }], { now: '2026-12-11T18:30:00.000Z', by: 'sup: host' });
  const [q] = Object.values(s.state.questions);
  assert.deepEqual(q.options, [{ key: 'a', text: 'Add open-position boost' }, { key: 'c', text: 'Narrower: only titles' }, { key: 'b', text: 'Leave it' }], 'an unlettered option never takes a letter another option has');
});

test('a question stored earlier with plain-string options takes Alex\'s answer instead of crashing (W-1054)', () => {
  const s = openStore(':memory:');
  s.appendAll([{ kind: 'ask', payload: { title: 'Q', options: strings } }], { now: '2026-12-11T17:00:00.000Z', by: 'sup: stream-1' });
  const [id] = Object.keys(s.state.questions);
  assert.equal(typeof s.state.questions[id].options[0], 'string', 'stored as filed before the gate, so replay is unchanged');
  s.appendAll([{ kind: 'answer', target: id, payload: { choice: 'C', note: 'DQ366 c' } }], { now: '2026-12-11T17:05:00.000Z', by: 'local-head' });
  assert.equal(s.state.questions[id].answer.choice, 'c');
  assert.throws(() => s.appendAll([{ kind: 'answer', target: id, payload: { choice: 'z' } }], { now: '2026-12-11T17:06:00.000Z', by: 'local-head' }), /no option \(z\)/);
});

test('keyed options pass through unchanged', () => {
  assert.deepEqual(optionsOf([{ key: 'x', text: 'X' }]), [{ key: 'x', text: 'X' }]);
});
