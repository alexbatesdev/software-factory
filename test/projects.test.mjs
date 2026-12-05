import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReadme } from '../core/spec.mjs';
import { buildProjects, inferRoots } from '../core/projects.mjs';

const README = `# Position End Date

Positions get an end date.

| | |
| --- | --- |
| Stage | Development |
| Status | In progress |
| Teamwork | https://acme.teamwork.com/app/tasks/100 |
| Owner | Casey Example |
`;

test("a planning README gives the project's title, Stage, Status, Teamwork root and Owner", () => {
  assert.deepEqual(parseReadme(README), { title: 'Position End Date', stage: 'Development', status: 'In progress', teamworkTask: '100', owner: 'Casey Example' });
  assert.deepEqual(parseReadme('# Draft idea\n\n| | |\n| --- | --- |\n| Stage | |\n| Teamwork | |\n'), { title: 'Draft idea', stage: null, status: null, teamworkTask: null, owner: null });
});

// Teamwork tree: 100 > (101 Editing > 111, 112), 102. Leaves are 111, 112 and 102 (D-013: a leaf is one PR).
const TREE = [
  { id: '101', name: 'Editing', parent: '100', status: 'new' },
  { id: '111', name: 'Edit modal', parent: '101', status: 'completed' },
  { id: '112', name: 'Bulk edit', parent: '101', status: 'new' },
  { id: '102', name: 'Import column', parent: '100', status: 'new' },
];
const PR = n => `https://github.com/acme-org/app/pull/${n}`;
const works = {
  'W-1': { id: 'W-1', phase: 'awaiting_human_approval', source: { type: 'teamwork', key: 'tw-112' }, links: { pr: PR(8) } },
  'W-2': { id: 'W-2', phase: 'implementation', source: { type: 'pr', key: 'app-9' }, links: { pr: PR(9) } },
};
const prs = new Map([
  ['app-7', { url: PR(7), number: 7, title: 'Unrelated fix', branch: 'alex/tw-1021-other', base: 'main', isDraft: false }],
  ['app-8', { url: PR(8), number: 8, title: 'Bulk edit', branch: 'alex/tw-112-bulk-edit', base: 'main', isDraft: false }],
  ['app-9', { url: PR(9), number: 9, title: 'Import column', branch: 'alex/tw-102-import', base: 'alex/tw-112-bulk-edit', isDraft: true }],
]);
const planning = [{ slug: '2026-10-position-end-date', readme: parseReadme(README), reqs: 12, openDecisions: 1, testPlans: ['111', '112'] }];

test('a project is its planning folder joined to its Teamwork tree; its leaves carry their record and PR, and progress counts finished leaves', () => {
  const [p] = buildProjects({ planning, trees: { 100: TREE }, works, prs }).projects;
  assert.equal(p.slug, '2026-10-position-end-date');
  assert.deepEqual([p.stage, p.status, p.owner, p.reqs, p.openDecisions], ['Development', 'In progress', 'Casey Example', 12, 1]);
  assert.deepEqual(p.leaves.map(l => [l.task, l.path, l.state, l.work, l.pr?.number ?? null, l.testPlan]), [
    ['111', 'Editing / Edit modal', 'done', null, null, true],
    ['112', 'Editing / Bulk edit', 'awaiting approval', 'W-1', 8, true],
    ['102', 'Import column', 'building', 'W-2', 9, false],
  ]);
  assert.deepEqual(p.progress, { done: 1, total: 3 });
});

test("a PR stacked on another PR's branch names it, and Alex's PRs outside every project are listed apart", () => {
  const { projects, loose } = buildProjects({ planning, trees: { 100: TREE }, works, prs });
  assert.equal(projects[0].leaves.find(l => l.task === '102').pr.stackedOn, 8);
  assert.deepEqual(loose.map(p => p.number), [7], 'tw-1021 is not task 102');
});

test('a project whose Teamwork tree is not read yet still shows, with no leaves', () => {
  const [p] = buildProjects({ planning, trees: {}, works, prs }).projects;
  assert.deepEqual([p.leaves.length, p.progress.total, p.treeRead], [0, 0, false]);
});

// Phase B (Alex 11-16, decision 5): no leaf of a project starts until the project has a spec with REQ IDs, the leaf a test
// plan, and no open decision touches it (mentions its task or a REQ its plan covers).
const gated = (over = {}) => buildProjects({ planning: [{ ...planning[0], reqs: 12, testPlanReqs: { 111: ['REQ-001'], 112: ['REQ-019'] }, decisions: [], factoryPlan: true, ...over }], trees: { 100: TREE }, works, prs }).projects[0];
const leaf = (p, t) => p.leaves.find(l => l.task === t);

test('a project leaf is ready to start once the spec has REQs, it has a test plan and no open decision touches it', () => {
  assert.deepEqual(leaf(gated(), '112').gate, { ready: true, reasons: [] });
});

test("a leaf waits for the project's spec, its own test plan, and any open decision that names its task or a REQ its plan covers", () => {
  assert.match(leaf(gated({ reqs: 0 }), '112').gate.reasons.join(), /spec\.md has no requirements \(REQ IDs\)/);
  assert.match(leaf(gated(), '102').gate.reasons.join(), /no test plan for task 102/);
  const d = (id, text) => ({ id, title: `t ${id}`, text });
  const p = gated({ decisions: [d('D-033', 'question: ... configured only for one customer (REQ-019).'), d('D-032', 'question: Is it in the public API?'), d('D-040', 'refs: tasks/111')] });
  assert.deepEqual(leaf(p, '112').gate, { ready: false, reasons: ['open decision D-033 (t D-033) covers REQ-019'] });
  assert.match(leaf(p, '111').gate.reasons.join(), /D-040 .* names task 111/);
  assert.ok(!leaf(p, '112').gate.reasons.some(r => r.includes('D-032')), 'a question tied to no task or REQ shows on the project but holds no task');
  assert.deepEqual(p.decisions.map(x => x.id), ['D-033', 'D-032', 'D-040']);
});

test("a decision keeps its full text, so a gate can see which REQ or task it mentions", async () => {
  const { parseDecisions } = await import('../core/spec.mjs');
  const [d] = parseDecisions('### D-033 — Two more customers\n- status: open\n- rationale: only one customer for now (REQ-019).\n');
  assert.match(d.text, /REQ-019/);
});

// Phase C (Alex 11-16): one planning job per project the factory is about to work, on the host stream, through a PR Alex merges.
const C = (over = {}, worksOver = works) => buildProjects({ planning: [{ ...planning[0], reqs: 12, testPlanReqs: { 111: [], 112: [] }, decisions: [], factoryPlan: false, factoryDecisions: [], ...over }], trees: { 100: TREE.map(n => ({ ...n, assignees: n.id === '112' ? ['Alex Bates'] : ['Casey Example'] })) }, works: worksOver, prs }).projects[0];

test('a leaf also waits for the project\'s factory plan, on main or its open planning PR, and open factory decisions hold it like the team\'s', () => {
  assert.match(leaf(C(), '112').gate.reasons.join(), /no factory implementation plan on project-planning main or the project's open planning PR \(projects\/2026-10-position-end-date\/factory\/implementation-plan\.md\)/);
  assert.deepEqual(leaf(C({ factoryPlan: true }), '112').gate, { ready: true, reasons: [] });
  const held = leaf(C({ factoryPlan: true, factoryDecisions: [{ id: 'FD-002', title: 'Bulk edit limit', text: 'needs: Casey\nrefs: 112' }] }), '112');
  assert.deepEqual(held.gate.reasons, ['open decision FD-002 (Bulk edit limit) names task 112']);
});

test('a project gets one planning job when the factory has a record on one of its tasks not built yet and no plan is on main', async () => {
  const { triageCreates } = await import('../core/projects.mjs');
  const queued = { ...works, 'W-3': { id: 'W-3', phase: 'ready', source: { type: 'teamwork', key: 'tw-102' }, links: {} } };
  const [c] = triageCreates([C({}, queued)], queued, { questionsTo: 'alex' });
  assert.deepEqual([c.title, c.repo, c.kind, c.phase, c.source], ['Plan project: Position End Date', 'project-planning', 'build', 'ready', { type: 'agent', by: 'factory (projects)', key: 'project:2026-10-position-end-date' }]);
  assert.deepEqual(triageCreates([C({ factoryPlan: true }, queued)], queued, {}), [], 'planned');
  assert.deepEqual(triageCreates([C({}, works)], works, {}), [], 'nothing of ours waiting to start');
  const open = { ...queued, 'W-9': { id: 'W-9', phase: 'implementation', source: { type: 'agent', by: 'factory (projects)', key: 'project:2026-10-position-end-date' } } };
  assert.deepEqual(triageCreates([C({}, open)], open, {}), [], 'one planning job at a time');
});

test("the planning job's brief keeps the work off main, names the files to write, the tasks missing test plans and where questions go", async () => {
  const { triageObjective } = await import('../core/projects.mjs');
  const unbuilt = p => ({ ...p, leaves: p.leaves.map(l => l.task === '102' ? { ...l, pr: null, work: null, state: 'not started' } : l) });
  const o = triageObjective(unbuilt(C()), { questionsTo: 'alex' });
  for (const want of [/branch alex\/factory\/2026-10-position-end-date-plan/, /never commit or push to main/i, /draft PR/, /Alex merges/,
    /projects\/2026-10-position-end-date\/factory\/implementation-plan\.md/, /factory\/decisions\.md/, /FD-001/, /built-test-plans/, /102 Import column/, /ask on this record/])
    assert.match(o, want);
  assert.doesNotMatch(o, /111 Edit modal.*missing/);
  assert.match(triageObjective(C(), { questionsTo: 'owner' }), /needs: Casey Example/);
  assert.match(triageObjective(C(), { questionsTo: 'developers' }), /needs: (Alex Bates, Casey Example|Casey Example, Alex Bates)/);
});

test('the brief plans only tasks not built yet; built ones are context, and only unbuilt ones get test plans drafted', async () => {
  const { triageObjective } = await import('../core/projects.mjs');
  const p = C(), o = triageObjective({ ...p, leaves: p.leaves.map(l => l.task === '102' ? { ...l, pr: null, work: null, state: 'not started' } : l) }, {});
  assert.match(o, /plan these 1 task\(s\): 102 Import column/);
  assert.match(o, /Already built or done \(context only\): 111 Edit modal; 112 Bulk edit/);
  assert.match(o, /Draft the missing test plans .*: 102 Import column\./);
});

// Phase D (Alex 11-16: "all of mine for now, eventually whole team's"): the team's open PRs, read-only.
const TEAM = [
  { url: PR(20), number: 20, title: 'Report column', author: 'casey-c', branch: 'casey/reports', base: 'main', isDraft: false, tasks: ['111'] },
  { url: PR(21), number: 21, title: 'Report filter', author: 'casey-c', branch: 'casey/report-filter', base: 'casey/reports', isDraft: true, tasks: [] },
  { url: PR(9), number: 9, title: 'Import column', author: 'alexbatesdev', branch: 'alex/tw-102-import', base: 'alex/tw-112-bulk-edit', isDraft: true, tasks: ['102'] },
];

test("a project task with no PR of Alex's shows a teammate's open PR that names it, with its author", () => {
  const p = buildProjects({ planning, trees: { 100: TREE.map(n => n.id === '111' ? { ...n, status: 'new' } : n) }, works, prs, teamPrs: TEAM, me: 'alexbatesdev' }).projects[0];
  assert.deepEqual([leaf(p, '111').pr?.number, leaf(p, '111').pr?.author, leaf(p, '111').state], [20, 'casey-c', 'PR open']);
  assert.equal(leaf(p, '102').pr.number, 9, "Alex's own PR still wins");
});

test("the team's other open PRs are listed by author with their stacks, Alex's own left out", () => {
  const { team } = buildProjects({ planning, trees: { 100: TREE }, works, prs, teamPrs: TEAM, me: 'alexbatesdev' });
  assert.deepEqual(team.map(p => [p.number, p.author, p.stackedOn]), [[20, 'casey-c', null], [21, 'casey-c', 20]]);
});

test("a team PR read keeps author, branch, base and the Teamwork tasks its branch or body names, not the body", async () => {
  const { readTeamPrs } = await import('../sources/github.mjs');
  const rows = [{ number: 20, title: 'Report column', url: PR(20), author: { login: 'casey-c' }, headRefName: 'casey/tw-111-reports', baseRefName: 'main', isDraft: false, body: 'Teamwork: https://acme.teamwork.com/app/tasks/112 and tasks/113' }];
  const [p] = await readTeamPrs(['app'], 'acme-org', async () => ({ stdout: JSON.stringify(rows) }));
  assert.deepEqual(p, { repo: 'app', url: PR(20), number: 20, title: 'Report column', author: 'casey-c', branch: 'casey/tw-111-reports', base: 'main', isDraft: false, tasks: ['111', '112'] });
});

test("a project is Alex's when he has a PR on it, the factory builds one of its tasks, or he owns it or is assigned to one of its tasks", () => {
  const P = (over = {}) => ({ ...planning[0], ...over });
  const tree = TREE.map(n => ({ ...n, assignees: ['Casey Example'] }));
  const mine = (pl, ws = {}, pr = new Map(), t = tree) => buildProjects({ planning: [pl], trees: { 100: t }, works: ws, prs: pr, me: 'alex-gh', meName: 'Alex Example' }).projects[0].mine;
  assert.equal(mine(P()), false, "someone else's project");
  assert.equal(mine(P(), works), true, 'the factory has a record on one of its tasks');
  assert.equal(mine(P(), {}, new Map([['app-8', { url: PR(8), number: 8, title: 't', branch: 'alex/tw-112-x', base: 'main', isDraft: false }]])), true, 'his own PR on a task');
  assert.equal(mine(P(), {}, new Map(), TREE.map(n => ({ ...n, assignees: n.id === '102' ? ['Alex Example'] : [] }))), true, 'assigned to a task');
  assert.equal(mine(P({ readme: { ...planning[0].readme, owner: 'Alex Example' } })), true, 'he owns it');
});

test("a project whose README names no Teamwork root takes its records' top-level task by title, so its tasks are gated (W-767)", () => {
  const readme = parseReadme(README.replace('https://acme.teamwork.com/app/tasks/100', '').replace('# Position End Date', '# TeamTailor: Switch to partner API'));
  const tt = { slug: '2026-11-teamtailor', readme, reqs: 0, testPlans: [], decisions: [] };
  const recs = { 'W-9': { id: 'W-9', phase: 'intake', source: { key: 'tw-201' }, project: { id: '200', name: 'Teamtailor - Switch to partner API' } },
    'W-8': { id: 'W-8', phase: 'intake', source: { key: 'tw-301' }, project: { id: '300', name: 'Customer Support' } } };
  const [p] = inferRoots([tt], recs);
  assert.equal(p.readme.teamworkTask, '200');
  const built = buildProjects({ planning: [p], trees: { 200: [{ id: '201', name: 'Flag', parent: '200' }] }, works: recs, prs: new Map() }).projects[0];
  assert.equal(built.leaves[0].work, 'W-9');
  assert.equal(built.leaves[0].gate.ready, false);
  assert.deepEqual(inferRoots([tt], { 'W-8': recs['W-8'] }), [tt], 'no title match leaves it unrooted');
  const twin = { 'W-7': { id: 'W-7', project: { id: '400', name: 'TeamTailor: switch to partner API' } } };
  assert.deepEqual(inferRoots([tt], { ...recs, ...twin }), [tt], 'two tasks with the title: no guess');
});

// W-822 (Alex 12-04): the factory's planning PR carries the project's decision log and merges at code-complete, not before.
test("a project's planning PR waits for code-complete, then its merge goes to Alex; nobody else's wait is replaced", async () => {
  const { planningMergeWaits } = await import('../core/projects.mjs');
  const { openStore } = await import('../core/store.mjs');
  const proj = states => [{ slug: 'tt', leaves: states.map((state, i) => ({ task: String(i), state })) }];
  const s = openStore(':memory:'), c = { now: '2026-12-04T23:30:00.000Z', by: 'factory (projects)' };
  const id = s.append({ kind: 'create', payload: { title: 'Plan project: TT', source: { type: 'agent', by: 'factory (projects)', key: 'project:tt' }, links: { pr: 'https://github.com/o/project-planning/pull/10' } } }, c).id;
  // The fixture has no review history, so the fold would move it on; a real planning record stays awaiting approval.
  const hold = () => { s.state.work[id].phase = 'awaiting_human_approval'; };
  hold();
  const step = states => { const cmds = planningMergeWaits(proj(states), s.state.work); for (const x of cmds) { s.append(x, c); hold(); } return cmds.length; };
  assert.equal(step(['in review', 'building', 'not started']), 1);
  assert.deepEqual([s.state.work[id].waitingOn.who, s.state.work[id].waitingOn.actor], ['project code-complete', 'other'], 'not on Alex before code-complete');
  assert.equal(step(['in review', 'in review', 'building']), 0, 'one wait while it stays incomplete');
  assert.equal(step(['in review', 'awaiting approval', 'done']), 1);
  assert.deepEqual([s.state.work[id].waitingOn.who, s.state.work[id].waitingOn.actor], ['Alex', 'alex']);
  assert.match(s.state.work[id].waitingOn.what, /^merge the planning PR #10: every task's code PR is in review$/);
  assert.equal(step(['in review', 'awaiting approval', 'done']), 0);
  s.append({ kind: 'event', target: id, payload: { type: 'wait', clear: true, evidence: 'x' } }, c); hold();
  s.append({ kind: 'event', target: id, payload: { type: 'wait', who: 'QA', what: 'a check', evidence: 'y' } }, { ...c, by: 'sup: host' }); hold();
  assert.equal(step(['building']), 0, "a wait someone else set stands");
});

test('W-845: pushes to a planning PR parked on code-complete ask no review; code-complete asks the one whole-PR review', async () => {
  const { planningMergeWaits } = await import('../core/projects.mjs');
  const { openStore } = await import('../core/store.mjs');
  const proj = states => [{ slug: 'tt', leaves: states.map((state, i) => ({ task: String(i), state })) }];
  const s = openStore(':memory:'), c = { now: '2026-12-05T11:00:00.000Z', by: 'factory (projects)' };
  const id = s.append({ kind: 'create', payload: { title: 'Plan project: TT', source: { type: 'agent', by: 'factory (projects)', key: 'project:tt' }, links: { pr: 'https://github.com/o/project-planning/pull/10' } } }, c).id;
  Object.assign(s.state.work[id], { phase: 'rereview', head: 'aaa1111' });
  s.append({ kind: 'event', target: id, payload: { type: 'wait', who: 'project code-complete', what: 'merges at code-complete', evidence: '0 of 2', actor: 'other' } }, c);
  for (const sha of ['bbb2222', 'ccc3333']) s.append({ kind: 'observe_head', target: id, payload: { sha, via: 'github', isDraft: true } }, { ...c, by: 'github' });
  const reviews = () => s.state.work[id].requests.filter(r => r.type === 'review');
  assert.equal(reviews().length, 0, 'audit pushes while parked ask for nothing');
  assert.deepEqual(planningMergeWaits(proj(['in review', 'building']), s.state.work), [], 'still parked before code-complete');
  for (const x of planningMergeWaits(proj(['in review', 'done']), s.state.work)) s.append(x, c);
  assert.deepEqual(reviews().map(r => r.head), ['ccc3333']);
  assert.equal(s.state.work[id].waitingOn, null);
  assert.deepEqual(planningMergeWaits(proj(['in review', 'done']), s.state.work), [], 'asked once');
});
