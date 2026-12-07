// CircleCI reads for W-501 (GET only): a branch's latest run of each job at a commit, and the tests that failed in it.
// Needs CIRCLE_TOKEN in the server's environment; without it nothing is read and check names decide as before.
const API = 'https://circleci.com/api/v2';
const FINISHED = ['success', 'failed', 'error', 'canceled'];

async function circle(path, f = fetch) {
  const r = await f(API + path, { headers: { 'Circle-Token': process.env.CIRCLE_TOKEN ?? '' } });
  if (!r.ok) throw new Error(`CircleCI ${r.status} for ${path.split('?')[0]}`);
  return r.json();
}
async function allPages(path, f, max = 20) {
  const out = [];
  for (let token = null, i = 0; i < max; i++) {
    const page = await circle(`${path}${token ? `${path.includes('?') ? '&' : '?'}page-token=${encodeURIComponent(token)}` : ''}`, f);
    out.push(...(page.items || []));
    if (!(token = page.next_page_token)) break;
  }
  return out;
}

// A GitHub App pipeline names its commit in trigger_parameters, an OAuth one in vcs (both seen 11-16).
const revision = p => p.vcs?.revision || p.trigger_parameters?.github_app?.commit_sha || p.trigger_parameters?.github_app?.checkout_sha;

export const circleReady = () => !!process.env.CIRCLE_TOKEN;

/**
 * Each finished job of the newest pipeline on `branch` (at `sha` when given) whose workflows are done:
 * Map("ci/circleci: <job>" → {status, tests}), tests being the failed test ids, or null when the job ran none.
 */
export async function readJobFailures(slug, branch, sha = null, f = fetch) {
  const pipelines = (await circle(`/project/${slug}/pipeline?branch=${encodeURIComponent(branch)}`, f)).items || [];
  for (const p of pipelines.filter(p => !sha || revision(p) === sha).slice(0, 5)) {
    const out = await jobsOf(p.id, slug, f);
    if (out) return out;
  }
  return null;
}

/** Each job of one pipeline once all its workflows finished, else null: Map("ci/circleci: <job>" → {status, tests, messages}). */
async function jobsOf(pipelineId, slug, f) {
  const workflows = (await circle(`/pipeline/${pipelineId}/workflow`, f)).items || [];
  if (!workflows.length || !workflows.every(w => FINISHED.includes(w.status))) return null;
  const out = new Map();
  for (const w of workflows) for (const j of await allPages(`/workflow/${w.id}/job`, f)) {
    if (j.status !== 'failed' || !j.job_number) { out.set(`ci/circleci: ${j.name}`, { status: j.status, tests: [] }); continue; }
    const tests = await allPages(`/project/${slug}/${j.job_number}/tests`, f);
    const failed = tests.filter(t => t.result === 'failure'), id = t => `${t.file || t.classname}::${t.name}`;
    out.set(`ci/circleci: ${j.name}`, { status: j.status, tests: tests.length ? failed.map(id) : null,
      messages: Object.fromEntries(failed.filter(t => t.message).map(t => [id(t), String(t.message).trim().slice(0, 400)])) });
  }
  return out;
}

/** DQ-332: the one pipeline a flake verdict named, by id: its commit, and its jobs once finished (null while running). */
export async function readPipeline(id, f = fetch) {
  const p = await circle(`/pipeline/${encodeURIComponent(id)}`, f);
  return { revision: revision(p) || null, jobs: await jobsOf(p.id, p.project_slug, f) };
}
