import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../core/store.mjs';
import { sourceCommands, sourceIndex } from '../core/correlate.mjs';
import { parseAcs } from '../core/derive.mjs';

const ctx = (by = 'test') => ({ now: '2026-10-30T18:00:00.000Z', by });
const PR = n => `https://github.com/acme-org/app/pull/${n}`;
const task = (tw, title) => ({ id: `tw-${tw}`, kind: 'task', ref: String(tw), title, url: `https://x.teamwork.com/app/tasks/${tw}`, description: '' });
const pr = (n, branch) => ({ id: `app-${n}`, kind: 'pr', repo: 'app', ref: `app#${n}`, title: `PR ${n}`, url: PR(n), branch, noFeedback: true });
const poll = (s, items, type) => sourceCommands(s.state, new Map(items.map(i => [i.id, i])), type, parseAcs).map(c => s.append(c, ctx('poller')));
const open = () => openStore(':memory:', { supervisors: ['sup: stream-2'] });

test("a task's own PR joins its record by branch instead of becoming a record (W-115/#8462, W-32/#8421)", () => {
  const s = open();
  poll(s, [task(41454539, 'Ask App asset'), task(41073672, 'Ashby req details')], 'teamwork');
  const [w115, w32] = Object.keys(s.state.work);
  s.append({ kind: 'update', target: w32, payload: { links: { pr: PR(8421) } } }, ctx());
  poll(s, [pr(8462, 'alex/confidential/ask-app-asset-confidential/41454539'), pr(8421, 'alex/ashby-req-details-sent-data/41073672')], 'pr');
  assert.equal(Object.keys(s.state.work).length, 2, 'no PR records');
  assert.equal(s.state.work[w115].links.pr, PR(8462));
  assert.ok(s.state.work[w115].aliases.includes('app-8462'));
  assert.ok(s.state.work[w32].aliases.includes('app-8421'));
  assert.deepEqual(poll(s, [pr(8462, 'alex/confidential/ask-app-asset-confidential/41454539')], 'pr'), [], 'a repeat poll is not news');
});

test("a worker's PR the poller filed first is absorbed when the record that produced it claims it (W-60/#8456)", () => {
  const s = open();
  poll(s, [task(41384318, 'Position end date')], 'teamwork');
  const [w60] = Object.keys(s.state.work);
  poll(s, [pr(8456, 'alex/position-end-date/5a-apply-engine')], 'pr');
  const placeholder = Object.keys(s.state.work).find(id => id !== w60);
  s.append({ kind: 'update', target: w60, payload: { links: { pr: PR(8456) } } }, ctx('sup: stream-2'));
  assert.equal(s.state.work[placeholder].phase, 'cancelled');
  assert.equal(s.state.work[placeholder].completion.absorbedInto, w60);
  assert.equal(s.state.work[w60].links.pr, PR(8456));
  assert.deepEqual(s.replay(), s.state);
});

test('a PR another live, owned record carries is never taken', () => {
  const s = open();
  poll(s, [task(1111111, 'A'), task(2222222, 'B')], 'teamwork');
  const [a, b] = Object.keys(s.state.work);
  s.append({ kind: 'update', target: a, payload: { owner: 'sup: stream-2', links: { pr: PR(9000) } } }, ctx());
  assert.equal(s.state.work[a].stream, 'sup: stream-2', 'owner and stream stay paired');
  poll(s, [pr(9000, 'no-task-in-branch')], 'pr');
  assert.equal(Object.keys(s.state.work).length, 2, 'a PR a record links is that record');
  assert.throws(() => s.append({ kind: 'update', target: b, payload: { links: { pr: PR(9000) } } }, ctx()), /already belongs to/);
});

test('a source item that leaves the read marks its record gone, once', () => {
  const s = open();
  poll(s, [task(3333333, 'C')], 'teamwork');
  poll(s, [], 'teamwork');
  assert.equal(Object.values(s.state.work)[0].upstream, 'gone');
  assert.deepEqual(poll(s, [], 'teamwork'), []);
});

test("a PR's own record wins over an older task record that links it (W-60 and W-86 on #8244)", () => {
  const s = open();
  poll(s, [task(41384318, 'Position end date')], 'teamwork');
  const [w60] = Object.keys(s.state.work);
  poll(s, [pr(8244, 'no-task-in-branch')], 'pr');
  const w86 = Object.keys(s.state.work).find(id => id !== w60);
  s.append({ kind: 'event', target: w60, payload: { type: 'relate', to: w86 } }, ctx());
  s.append({ kind: 'update', target: w60, payload: { links: { pr: PR(8244) } } }, ctx());
  assert.deepEqual(poll(s, [pr(8244, 'no-task-in-branch')], 'pr'), []);
});

test('a mutation-tester PR becomes a record like any other (Alex, 11-09)', () => {
  const s = open();
  const cmds = sourceCommands(s.state, new Map([['app-8283', pr(8283, 'alex/mutation-tester')]]), 'pr', parseAcs, {});
  assert.equal(cmds.length, 1);
});

test("after an absorb, the PR belongs to the record that claimed it, not the placeholder", () => {
  const s = open();
  poll(s, [task(41384318, 'Position end date')], 'teamwork');
  const [w60] = Object.keys(s.state.work);
  poll(s, [pr(8456, 'alex/position-end-date/5a-apply-engine')], 'pr');
  s.append({ kind: 'update', target: w60, payload: { links: { pr: PR(8456) } } }, ctx('sup: stream-2'));
  const placeholder = Object.keys(s.state.work).find(id => id !== w60), before = structuredClone(s.state.work[placeholder]);
  assert.equal(sourceIndex(s.state).get('app-8456'), w60);
  poll(s, [{ ...pr(8456, 'alex/position-end-date/5a-apply-engine'), title: 'Renamed PR' }], 'pr');
  assert.deepEqual(s.state.work[placeholder], before, 'the cancelled placeholder is never refreshed again');
});

test('a second PR naming a task that already has a PR gets its own record, never joins the task', () => {
  const s = open();
  poll(s, [task(41454542, 'Edit modal custom fields')], 'teamwork');
  const [w] = Object.keys(s.state.work);
  s.append({ kind: 'update', target: w, payload: { links: { pr: PR(8469) } } }, ctx());
  poll(s, [pr(8480, 'alex/confidential/edit-modal-part-2/41454542')], 'pr');
  assert.equal(s.state.work[w].links.pr, PR(8469));
  assert.equal(Object.keys(s.state.work).length, 2, 'the second PR is its own record');
});

test('a worker PR joins the one live record whose notes name its branch, even before the branch is linked (W-180: #8535 into W-124)', () => {
  const at = now => ({ now, by: 'poller' });
  const run = now => {
    const s = open();
    const id = s.append({ kind: 'create', payload: { title: 'Ask App assign_assets', kind: 'build', criteria: ['checked'] } }, at(now)).id;
    s.append({ kind: 'event', target: id, payload: { type: 'assign', assignmentId: 'R1', kind: 'implementation', status: 'started', owner: 'sup: stream-2', evidence: 'brief' } }, at(now));
    s.append({ kind: 'event', target: id, payload: { type: 'note', text: 'Worker on branch alex/ask-app/assign-assets-check, PR to follow.' } }, at(now));
    for (const c of sourceCommands(s.state, new Map([[`app-8535`, pr(8535, 'alex/ask-app/assign-assets-check')]]), 'pr', parseAcs)) s.append(c, at(now));
    return { s, id };
  };
  const { s, id } = run('2026-11-06T00:00:00.000Z');
  assert.deepEqual(Object.keys(s.state.work), [id], 'no duplicate record');
  assert.equal(s.state.work[id].links.pr, PR(8535));
  assert.equal(Object.keys(run('2026-11-04T18:48:00.000Z').s.state.work).length, 2, 'rows from before the rule replay as they were decided');
});

test('a worker PR joins the live record its supervisor named the branch on (W-180 repeat: #8570 into W-137)', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const at = { now: '2026-11-06T00:00:00.000Z', by: 'sup: stream-1' };
  const s = open();
  const id = s.append({ kind: 'create', payload: { title: 'Granted employees read custom fields', kind: 'build', criteria: ['readable'] } }, at).id;
  s.appendAll(commandsFor('assign', { work: id, assignmentId: 'R1', kind: 'implementation', status: 'started', owner: 'sbx: stream-1', evidence: 'brief file', branch: 'alex/confidential/granted-employee-custom-fields' }), at);
  for (const c of sourceCommands(s.state, new Map([['app-8570', pr(8570, 'alex/confidential/granted-employee-custom-fields')]]), 'pr', parseAcs)) s.append(c, { ...at, by: 'poller' });
  assert.deepEqual(Object.keys(s.state.work), [id], 'no duplicate record');
  assert.equal(s.state.work[id].links.pr, PR(8570));
});

test("a Teamwork record's objective is the task's description, so triage can read the task; one a seat wrote is kept (W-303)", () => {
  const s = open(), at = { now: '2026-11-10T00:00:00.000Z', by: 'poller' }, cfg = { now: at.now };
  const t = { ...task(41517664, 'Carrix | INVESTIGATE'), description: 'Termination did not remove the future position.' };
  const run = items => sourceCommands(s.state, new Map(items.map(i => [i.id, i])), 'teamwork', parseAcs, cfg).map(c => s.append(c, at));
  run([t]);
  const [id] = Object.keys(s.state.work);
  assert.equal(s.state.work[id].objective, 'Termination did not remove the future position.');
  assert.deepEqual(run([t]), [], 'no change, no command');
  s.append({ kind: 'update', target: id, payload: { objective: 'Scoped by board lead' } }, at);
  run([{ ...t, description: 'Edited in Teamwork' }]);
  assert.equal(s.state.work[id].objective, 'Scoped by board lead');
  const old = open();
  sourceCommands(old.state, new Map([[t.id, t]]), 'teamwork', parseAcs, { now: '2026-11-09T00:00:00.000Z' }).map(c => old.append(c, ctx('poller')));
  assert.equal(Object.values(old.state.work)[0].objective || '', '', 'rows logged before the change replay as before');
});

test("a hand-made record that links a Teamwork task is that task's record: the poller joins it instead of filing a duplicate (W-352/W-354)", () => {
  const s = open(), at = now => ({ now, by: 'test' });
  const id = s.append({ kind: 'create', payload: { title: 'ACME | INVESTIGATE', links: { source: 'https://acme.teamwork.com/app/tasks/41503361' } } }, at('2026-11-10T20:00:00.000Z')).id;
  const seen = s.append({ kind: 'observe_source', payload: { ...task(41503361, 'ACME | INVESTIGATE | User Unable To Submit Req'), support: true } }, at('2026-11-10T20:01:00.000Z')).id;
  assert.equal(seen, id, 'joined, not a second record');
  assert.ok(s.state.work[id].aliases.includes('tw-41503361'));
  assert.equal(s.state.work[id].support, true, 'a support task makes its joined record support work');
  assert.equal(Object.keys(s.state.work).length, 1);
  const old = open();
  old.append({ kind: 'create', payload: { title: 'x', links: { source: 'https://acme.teamwork.com/app/tasks/7' } } }, at('2026-11-10T18:00:00.000Z'));
  old.append({ kind: 'observe_source', payload: task(7, 'x') }, at('2026-11-10T18:01:00.000Z'));
  assert.equal(Object.keys(old.state.work).length, 2, 'replay before the change keeps its two records');
});

test("a record closed as a duplicate hands its PR key to the record it duplicates, and an already-closed one can be absorbed after the fact (W-365: #8699, W-364 -> W-359)", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = open(), c = { now: '2026-11-10T21:30:00.000Z', by: 'test' };
  const keep = s.append({ kind: 'create', payload: { title: 'PortNOLA support', source: { type: 'teamwork', key: 'tw-41525276' } } }, c).id;
  const dup = s.append({ kind: 'create', payload: { title: 'PR 8699', source: { type: 'pr', key: 'app-8699' } } }, c).id;
  s.appendAll(commandsFor('triage', { work: dup, bucket: 'close', reason: 'duplicate', of: keep, note: 'same PR' }), c);
  assert.equal(sourceIndex(s.state).get('app-8699'), keep);
  const old = s.append({ kind: 'create', payload: { title: 'PR 9', source: { type: 'pr', key: 'app-9' } } }, c).id;
  s.append({ kind: 'event', target: old, payload: { type: 'withdraw', note: 'Duplicate of it, closed before W-365' } }, c);
  assert.equal(sourceIndex(s.state).get('app-9'), old, 'an old close still holds its key');
  s.append({ kind: 'event', target: old, payload: { type: 'absorb', into: keep } }, c);
  assert.equal(sourceIndex(s.state).get('app-9'), keep, 'repair: absorbing the closed record moves the key');
  assert.match(s.state.work[old].completion.withdrawn, /Duplicate/, 'the close reason stays');
});

test("the record a duplicate is folded into takes its PR link too, when it has none, so the ready gate can mark that PR (W-418: W-359 sat 24h with no PR)", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const s = open(), c = { now: '2026-11-11T22:00:00.000Z', by: 'test' };
  const pr = 'https://github.com/acme-org/app/pull/8699';
  const keep = s.append({ kind: 'create', payload: { title: 'PortNOLA support', source: { type: 'teamwork', key: 'tw-41525276' }, links: { branch: 'hotfix/x' } } }, c).id;
  const dup = s.append({ kind: 'create', payload: { title: 'PR 8699', source: { type: 'pr', key: 'app-8699' }, links: { pr } } }, c).id;
  s.appendAll(commandsFor('triage', { work: dup, bucket: 'close', reason: 'duplicate', of: keep, note: 'same PR' }), c);
  assert.deepEqual([s.state.work[keep].links.pr, s.state.work[keep].links.branch], [pr, 'hotfix/x'], 'the PR moves; the branch the record has stays');
  const other = 'https://github.com/acme-org/app/pull/9';
  const keep2 = s.append({ kind: 'create', payload: { title: 'Has a PR', links: { pr: other } } }, c).id;
  const dup2 = s.append({ kind: 'create', payload: { title: 'PR 10', source: { type: 'pr', key: 'app-10' }, links: { pr: 'https://github.com/acme-org/app/pull/10' } } }, c).id;
  s.append({ kind: 'event', target: dup2, payload: { type: 'absorb', into: keep2 } }, c);
  assert.equal(s.state.work[keep2].links.pr, other, 'a record that has its own PR keeps it');
});

test("a PR whose key a record already holds, on a record with no PR link, is linked on the next poll (W-418 repair: W-359 holds #8699's key since 11-10)", async () => {
  const s = open(), c = { now: '2026-11-11T22:00:00.000Z', by: 'test' };
  const keep = s.append({ kind: 'create', payload: { title: 'PortNOLA', source: { type: 'teamwork', key: 'tw-41525276' }, aliases: ['app-8699'] } }, c).id;
  const items = new Map([['app-8699', pr(8699, 'alex/support/41525276-portnola-variable-pay')]]);
  const cmds = sourceCommands(s.state, items, 'pr', () => [], { now: c.now });
  assert.equal(cmds.length, 1, 'the poll asks to link it');
  s.appendAll(cmds, c);
  assert.equal(s.state.work[keep].links.pr, PR(8699));
  assert.equal(sourceCommands(s.state, items, 'pr', () => [], { now: c.now }).length, 0, 'and then rests');
  assert.equal(Object.keys(s.state.work).length, 1);
});

test('a PR on a branch two live records share joins both, keyed to the task the branch names (W-712: #9176 for W-674 and W-675)', async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const branch = 'alex/trillium-share-link-fields-41640231';
  const run = now => {
    const s = open(), at = { now, by: 'sup: stream-2' };
    poll(s, [task(41588541, 'Trillium share link fields'), task(41640231, 'Trillium palettes')], 'teamwork');
    const [w674, w675] = Object.keys(s.state.work);
    for (const id of [w674, w675]) s.appendAll(commandsFor('assign', { work: id, assignmentId: 'R1', kind: 'implementation', status: 'started', owner: 'sbx: stream-2', evidence: 'one coordinated job', branch }), at);
    for (const c of sourceCommands(s.state, new Map([['app-9176', pr(9176, branch)]]), 'pr', parseAcs)) s.append(c, { ...at, by: 'poller' });
    return { s, w674, w675 };
  };
  const { s, w674, w675 } = run('2026-12-01T19:30:00.000Z');
  assert.deepEqual(Object.keys(s.state.work), [w674, w675], 'no pr-feedback record');
  assert.equal(s.state.work[w674].links.pr, PR(9176));
  assert.equal(s.state.work[w675].links.pr, PR(9176));
  assert.equal(sourceIndex(s.state).get('app-9176'), w675, 'the key sits with the task the branch names');
  assert.deepEqual(s.state.work[w674].related.map(r => [r.to, r.kind]), [[w675, 'same-work']]);
  assert.equal(Object.keys(run('2026-12-01T18:20:45.000Z').s.state.work).length, 3, 'rows from before the rule replay as they were decided');
});

test("a re-cut PR on the branch a live record names replaces the PR it carried, instead of opening a record (W-802: #9297 for W-671)", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const branch = 'hotfix/republic-finance-ignored-email-domains';
  const run = now => {
    const s = open(), at = { now, by: 'sup: stream-2' };
    poll(s, [task(41625638, 'Republic Finance Okta duplicates')], 'teamwork');
    const [w671] = Object.keys(s.state.work);
    s.appendAll(commandsFor('assign', { work: w671, assignmentId: 'R1', kind: 'implementation', status: 'started', owner: 'sbx: stream-2', evidence: 'first cut', branch: 'alex/republic-finance-41625638' }), at);
    for (const c of sourceCommands(s.state, new Map([['app-9218', pr(9218, 'alex/republic-finance-41625638')]]), 'pr', parseAcs)) s.append(c, { ...at, by: 'poller' });
    s.appendAll(commandsFor('progress', { work: w671, text: 're-cut on production', branch }), at);
    for (const c of sourceCommands(s.state, new Map([['app-9218', pr(9218, 'alex/republic-finance-41625638')], ['app-9297', pr(9297, branch)]]), 'pr', parseAcs)) s.append(c, { ...at, by: 'poller' });
    return { s, w671 };
  };
  const { s, w671 } = run('2026-12-04T18:30:00.000Z');
  assert.deepEqual(Object.keys(s.state.work), [w671], 'no pr-feedback record for the re-cut');
  assert.equal(s.state.work[w671].links.pr, PR(9297));
  assert.match(s.state.work[w671].updates.map(u => u.text).join('\n'), /re-cut on hotfix\/republic-finance-ignored-email-domains, replacing .*9218/);
  assert.equal(sourceIndex(s.state).get('app-9218'), w671, 'the old PR still maps to the record');
  assert.equal(Object.keys(run('2026-12-04T17:21:00.000Z').s.state.work).length, 2, 'rows from before the rule replay as they were decided');
});

test("a re-cut PR whose key the record already absorbed still becomes its PR (W-802: W-801 closed as W-671's duplicate)", async () => {
  const { commandsFor } = await import('../core/actions.mjs');
  const branch = 'hotfix/republic-finance-ignored-email-domains', at = { now: '2026-12-04T18:30:00.000Z', by: 'sup: stream-2' };
  const s = open();
  poll(s, [task(41625638, 'Republic Finance Okta duplicates')], 'teamwork');
  const [w671] = Object.keys(s.state.work);
  s.appendAll(commandsFor('assign', { work: w671, assignmentId: 'R1', kind: 'implementation', status: 'started', owner: 'sbx: stream-2', evidence: 'cut', branch: 'alex/republic-finance-41625638' }), at);
  for (const c of sourceCommands(s.state, new Map([['app-9218', pr(9218, 'alex/republic-finance-41625638')]]), 'pr', parseAcs)) s.append(c, { ...at, by: 'poller' });
  s.appendAll(commandsFor('progress', { work: w671, text: 're-cut', branch }), at);
  s.append({ kind: 'update', target: w671, payload: { aliases: [...s.state.work[w671].aliases, 'app-9297'] } }, at);
  for (const c of sourceCommands(s.state, new Map([['app-9297', pr(9297, branch)]]), 'pr', parseAcs, { now: at.now })) s.append(c, { ...at, by: 'poller' });
  assert.equal(s.state.work[w671].links.pr, PR(9297));
  assert.match(s.state.work[w671].updates.at(-1).text, /re-cut on .*replacing .*9218 \(W-802\)/);
});

test("a record may take a PR its same-work partner holds, whichever side recorded the link (W-812: W-675 and #9302)", async () => {
  const { claimPr, sameWorkPartners } = await import('../core/correlate.mjs');
  const PR = 'https://github.com/o/r/pull/9302';
  const state = { work: {
    'W-674': { id: 'W-674', related: [{ to: 'W-675', kind: 'same-work' }], links: { pr: PR } },
    'W-675': { id: 'W-675', related: [], links: {} },
    'W-9': { id: 'W-9', related: [], links: {} } } };
  const idx = new Map([['r-9302', 'W-674']]);
  assert.deepEqual(sameWorkPartners(state.work, 'W-675'), ['W-674']);
  assert.equal(claimPr(state, 'W-675', PR, idx), null);
  assert.throws(() => claimPr(state, 'W-9', PR, idx), /already belongs to W-674/);
});

test('support carries across a same-work link from either side from the cutoff on; earlier events replay one-way (W-813)', async () => {
  const { supportOf } = await import('../core/store.mjs');
  const state = { work: { 'W-674': { id: 'W-674', support: true, related: [{ to: 'W-675', kind: 'same-work' }] }, 'W-675': { id: 'W-675', related: [] } } };
  assert.equal(supportOf(state, 'W-675'), true, 'W-674 named the link; W-675 is support work too');
  assert.equal(supportOf(state, 'W-675', '2026-12-04T19:00:00.000Z'), false, 'replayed as recorded before the rule');
});

test('one place decides same-work partners: no other module filters related links by kind (W-813)', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const hits = [];
  for (const dir of ['core', 'bin', 'sources', 'hosts', 'wake', 'mcp'])
    for (const f of readdirSync(new URL(`../${dir}/`, import.meta.url)).filter(f => f.endsWith('.mjs')))
      if (readFileSync(new URL(`../${dir}/${f}`, import.meta.url), 'utf8').includes("kind === 'same-work'")) hits.push(`${dir}/${f}`);
  assert.deepEqual(hits.sort(), ['core/store.mjs', 'core/work.mjs'], 'work.mjs sameWorkPartners, and store.mjs only for replay before SAME_WORK_BOTH_FROM');
});
