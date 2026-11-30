import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priorDecisions, projectOf } from '../core/decisions.mjs';

const PED = { slug: '2026-10-position-end-date', readme: { teamworkTask: '41384290' }, settled: [
  { id: 'D-043', title: 'Non-admins can edit the end date on the default requisition form', text: '- refs: supersedes D-042, D-023, REQ-046' },
  { id: 'D-044', title: 'REQ-046 change synced to Teamwork before the spec was final', text: '- refs: planning-system-pilot D-024, D-043, REQ-046, https://builtforteams.teamwork.com/app/tasks/41588758' },
  { id: 'D-040', title: 'Flag removal task created before the spec was final', text: 'refs: https://builtforteams.teamwork.com/app/tasks/41500000' },
] };
const state = () => ({
  work: {
    'W-588': { id: 'W-588', project: { id: '41384290', name: 'Position End Date' }, links: { source: 'https://builtforteams.teamwork.com/app/tasks/41588758', pr: 'https://github.com/builtforteams/built-rails/pull/8973' } },
    'W-599': { id: 'W-599', title: 'Position End Date project spec', repo: 'project-planning', links: { branch: 'alex/factory/2026-10-position-end-date-tb267' } },
    'W-9': { id: 'W-9', project: { id: '1', name: 'Other' }, links: {} },
  },
  questions: {
    'TB-267': { title: 'End date in req history', work: 'W-599', status: 'answered', answer: { choice: 'a' } },
    'TB-270': { title: 'Retain the read-only end date for non-admins?', work: 'W-588', status: 'open' },
    'TB-5': { title: 'Unrelated', work: 'W-9', status: 'answered', answer: { choice: 'b' } },
    'TB-6': { title: 'Intake', work: 'W-588', status: 'answered', checkpoint: 'intake', answer: { choice: 'a' } },
  },
});

test("answering TB-270 finds Casey's D-043 and the project's earlier TB answers, not other projects' or checkpoints (W-678)", () => {
  const p = priorDecisions(state(), 'TB-270', [PED]);
  assert.deepEqual(p.decisions.map(d => d.id), ['D-043', 'D-044'], "D-044 names the record's task; D-043 is the decision it refers to");
  assert.deepEqual(p.tbs.map(t => t.id), ['TB-267'], 'same project through the branch slug; not TB-5, not the checkpoint');
  assert.equal(p.unchecked, null);
});

test('a record with no planning project, or no planning read, says the product decisions were not checked (W-678)', () => {
  assert.match(priorDecisions(state(), 'TB-5', [PED]).unchecked, /maps to no planning project/);
  assert.match(priorDecisions(state(), 'TB-270', null).unchecked, /hasn't been read/);
  assert.match(priorDecisions(state(), 'TB-270', [{ ...PED, settled: undefined }]).unchecked, /predates settled decisions/);
  assert.equal(projectOf(state().work['W-599'], [PED]).slug, PED.slug);
});
