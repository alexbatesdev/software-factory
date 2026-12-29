// GitHub reads for the factory. Reads only: marking ready, merging and review checks are effects, not sources.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
// One script owns the threads query, shared with the triage skill; it lives outside this repo.
const THREADS_SH = join(homedir(), '.claude/skills/triage/threads.sh');

/** threads.sh lines for Alex's open PRs and for PRs that tracked records link. `own` is the set of Alex's open PR specs. */
export async function readPrLines({ owner, tracked = [], ignore = [] }, run = exec) {
  const { stdout } = await run('gh', ['search', 'prs', '--author=@me', '--state=open', `--owner=${owner}`,
    // The search index lags a merge, but each result carries its own fresh state.
    '--limit', '1000', '--json', 'repository,number,state', '--jq', '.[] | select(.state == "open") | "\\(.repository.name):\\(.number)"'], { maxBuffer: 1 << 22 });
  // W-926 (Alex 12-09): a repo the factory ignores is never read, whether the PR is Alex's or a record links it.
  const kept = x => !ignore.includes(x.split(':')[0]);
  const own = stdout.split('\n').filter(Boolean).filter(kept);
  const extra = tracked.filter(kept).filter(x => !own.includes(x));
  const lines = [];
  if (own.length) lines.push(...(await run(THREADS_SH, own, { maxBuffer: 1 << 25 })).stdout.split('\n').filter(Boolean));
  // An unreachable linked PR stays unverified rather than failing the whole read.
  if (extra.length) try { lines.push(...(await run(THREADS_SH, extra, { maxBuffer: 1 << 25 })).stdout.split('\n').filter(Boolean)); } catch {}
  return { lines, own: new Set(own) };
}

/** Fresh state of each PR URL, 40 per GraphQL call; an unreadable PR is left out. */
/** GitHub's compare status of head against base: ahead or identical means head descends from base. */
export async function readCompare(owner, repo, base, head, run = exec) {
  return (await run('gh', ['api', `repos/${owner}/${repo}/compare/${base}...${head}`, '--jq', '.status'], { timeout: 30000 })).stdout.trim();
}

/** Open PRs into `base`, with their head commit (W-808: a release PR into production may already carry a fix). */
export async function readOpenPrsInto(owner, repo, base, run = exec) {
  const { stdout } = await run('gh', ['pr', 'list', '-R', `${owner}/${repo}`, '--base', base, '--state', 'open', '--json', 'url,headRefOid', '--limit', '30'], { timeout: 30000 });
  return JSON.parse(stdout).map(p => ({ url: p.url, head: p.headRefOid }));
}

/**
 * W-593: how far a PR grew since its reviewed head, and its size then. Growth is the reviewed...head diff over files in the PR's
 * own diff at head, so a merge of main into the branch isn't counted. limit = min(pct% of size, lines).
 * ponytail: GitHub's compare lists at most 300 files per diff; a PR past that undercounts, which lowers the limit (more re-reviews).
 */
export async function readGrowth(owner, repo, prBase, reviewed, head, { pct = 30, lines = 1000 } = {}, run = exec) {
  const cmp = async (a, b) => JSON.parse((await run('gh', ['api', `repos/${owner}/${repo}/compare/${a}...${b}`, '--jq', '{status, files: [.files[]? | {f: .filename, n: (.additions + .deletions)}]}'], { timeout: 60000, maxBuffer: 1 << 24 })).stdout);
  const [now, then, step] = [await cmp(prBase, head), await cmp(prBase, reviewed), await cmp(reviewed, head)];
  const own = new Set(now.files.map(x => x.f)), sum = fs => fs.reduce((n, x) => n + x.n, 0);
  const size = sum(then.files), grown = sum(step.files.filter(x => own.has(x.f)));
  return { status: step.status, grown, size, limit: Math.min(Math.ceil(size * pct / 100), lines) };
}

export async function readPrs(urls, run = exec) {
  const out = [];
  for (let i = 0; i < urls.length; i += 40) {
    const chunk = urls.slice(i, i + 40).map(u => [u, String(u).match(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/)]).filter(([, m]) => m);
    if (!chunk.length) continue;
    const q = `query{${chunk.map(([, m], j) => `p${j}: repository(owner:"${m[1]}",name:"${m[2]}"){pullRequest(number:${m[3]}){url state isDraft author{login} autoMergeRequest{enabledAt} changedFiles additions deletions files(first:100){nodes{path additions deletions}} headRefOid mergedAt mergeCommit{oid} reviewDecision mergeStateStatus baseRefName labels(first:30){nodes{name}} reviewThreads(first:100){nodes{isResolved}} commits(last:100){nodes{commit{oid}}} latestOpinionatedReviews(first:20){nodes{state author{login} commit{oid}}}}}`).join(' ')}}`;
    const { data } = JSON.parse((await run('gh', ['api', 'graphql', '-f', `query=${q}`], { timeout: 30000, maxBuffer: 1 << 23 })).stdout);
    chunk.forEach(([url], j) => { const p = data?.[`p${j}`]?.pullRequest; if (p) out.push({ url, state: p.state, isDraft: p.isDraft, author: p.author?.login || null, autoMerge: !!p.autoMergeRequest, changedFiles: p.changedFiles ?? null, files: p.files?.nodes || null, additions: p.additions ?? null, deletions: p.deletions ?? null, head: p.headRefOid, mergedAt: p.mergedAt, mergeCommit: p.mergeCommit?.oid || null, reviewDecision: p.reviewDecision || null, mergeState: p.mergeStateStatus || null, base: p.baseRefName || null,
      unresolvedThreads: p.reviewThreads ? p.reviewThreads.nodes.filter(t => !t.isResolved).length : null,
      approvals: (p.latestOpinionatedReviews?.nodes || []).filter(r => r.state === 'APPROVED').map(r => ({ by: r.author?.login, commit: r.commit?.oid || null })),
      recentCommits: (p.commits?.nodes || []).map(c => c.commit.oid), labels: (p.labels?.nodes || []).map(l => l.name),
      approvedBy: (p.latestOpinionatedReviews?.nodes || []).filter(r => r.state === 'APPROVED').map(r => r.author?.login).filter(Boolean) }); });
  }
  return out;
}

const RED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE'];
const CONTEXTS = 'contexts(first:50){nodes{... on CheckRun{name conclusion detailsUrl} ... on StatusContext{context state targetUrl}}}';
const redNodes = roll => (roll?.contexts?.nodes || []).filter(c => RED.includes(c.conclusion || c.state));
const redChecks = roll => redNodes(roll).map(c => c.name || c.context);
const redLinks = roll => Object.fromEntries(redNodes(roll).filter(c => c.detailsUrl || c.targetUrl).map(c => [c.name || c.context, c.detailsUrl || c.targetUrl]));
/** Merge and CI state of each repo:num spec at its head, 30 per GraphQL call. `conflict` is only true once GitHub has computed it. */
/** @param me Alex's login: his own reviews and threads are not feedback to act on. */
// A bot (a GitHub app, or a 🤖-signed account like Hermes) counts only when it reports a finding.
const isBot = c => c.author?.__typename === 'Bot' || c.body.trimStart().startsWith('🤖');
const isFinding = body => body.includes('codex-code-review-finding') || /hermes-verdict \w+ \([^)]*found=[1-9]/.test(body);
const ISSUE = 'id number url state createdAt author{login __typename} comments(last:1){nodes{author{login}}}';
export async function readPrHealth(specs, owner, run = exec, me = null, since = '') {
  const out = new Map();
  for (let i = 0; i < specs.length; i += 30) {
    const chunk = specs.slice(i, i + 30).map(x => x.split(':'));
    const q = `query{${chunk.map(([repo, n], j) => `p${j}: repository(owner:"${owner}",name:"${repo}"){pullRequest(number:${n}){baseRefName mergeable headRefOid body reviews(last:20,states:[CHANGES_REQUESTED]){nodes{id url author{login} commit{oid}}} comments(last:30){nodes{id url createdAt body author{login __typename}}} summaries: reviews(last:20,states:[COMMENTED]){nodes{id url submittedAt body author{login __typename}}} refs: timelineItems(last:50,itemTypes:[CROSS_REFERENCED_EVENT]){nodes{... on CrossReferencedEvent{source{... on Issue{${ISSUE} subIssues(first:50){nodes{${ISSUE}}}}}}}} reviewThreads(first:100){nodes{id isResolved comments(first:1){nodes{url body author{login __typename}}} last:comments(last:1){nodes{author{login}}}}} commits(last:1){nodes{commit{statusCheckRollup{state ${CONTEXTS}}}}}}}`).join(' ')}}`;
    const { data } = JSON.parse((await run('gh', ['api', 'graphql', '-f', `query=${q}`], { timeout: 30000, maxBuffer: 1 << 23 })).stdout);
    chunk.forEach(([repo, n], j) => {
      const p = data?.[`p${j}`]?.pullRequest; if (!p) return;
      const roll = p.commits?.nodes?.[0]?.commit?.statusCheckRollup;
      const failing = redChecks(roll), failingLinks = redLinks(roll);
      // Only named checks count: a cancelled bot run (Teamwork Sync) turns the rollup red without any CI failing.
      const by = x => x?.author?.login || 'ghost';
      // Feedback still to act on: a change request on the current head (a later push answered older ones), and an
      // unresolved thread whose last word isn't Alex's (workers reply from his account; only he resolves).
      const changesRequested = (p.reviews?.nodes || []).filter(r => by(r) !== me && r.commit?.oid === p.headRefOid).map(r => ({ id: r.id, by: by(r), url: r.url }));
      const threads = (p.reviewThreads?.nodes || []).filter(t => !t.isResolved && by(t.comments?.nodes?.[0]) !== me && by(t.last?.nodes?.[0]) !== me)
        .map(t => ({ id: t.id, by: by(t.comments.nodes[0]), url: t.comments.nodes[0]?.url, bot: isBot({ ...t.comments.nodes[0], body: t.comments.nodes[0]?.body || '' }) }));
      // Conversation comments and review summaries can't be resolved: anything another person (or a codex finding) said after
      // Alex last spoke counts. `since` keeps the first read from reopening records on old comments.
      const lastMine = [since, ...(p.comments?.nodes || []).filter(c => by(c) === me).map(c => c.createdAt)].sort().at(-1) || '';
      const said = [...(p.comments?.nodes || []), ...(p.summaries?.nodes || []).map(r => ({ ...r, createdAt: r.submittedAt }))]
        .filter(c => by(c) !== me && c.body?.trim() && (!isBot(c) || isFinding(c.body)) && c.createdAt > lastMine)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(c => ({ id: c.id, by: by(c), url: c.url }));
      // QA files findings as sub-issues of an issue that references the PR (#8244): each open one is feedback until QA closes it.
      const issues = [...new Map((p.refs?.nodes || []).map(r => r.source).filter(x => x?.id).flatMap(x => x.subIssues?.nodes?.length ? x.subIssues.nodes : [x])
        .filter(x => x.state === 'OPEN' && by(x) !== me && x.author?.__typename !== 'Bot' && by(x.comments?.nodes?.[0]) !== me && x.createdAt > since).map(x => [x.id, { id: x.id, by: by(x), url: x.url }])).values()];
      // The Teamwork tasks the body links (W-519: a PR links only the task it completes); a bare number is a mention.
      const bodyTasks = [...new Set([...String(p.body || '').matchAll(/teamwork\.com\/app\/tasks\/(\d+)/g)].map(m => m[1]))];
      out.set(`${repo}:${n}`, { head: p.headRefOid, base: p.baseRefName, conflict: p.mergeable === 'CONFLICTING', failing, failingLinks, changesRequested, threads, comments: [...said, ...issues], bodyTasks });
    });
  }
  return out;
}

/** Main's head per repo: its sha, its sha again when all CI is green, the checks failing there (a pending check isn't failing), and the checks that passed. */
export async function readMain(repos, owner, run = exec) {
  if (!repos.length) return new Map();
  const q = `query{${repos.map((r, i) => `r${i}: repository(owner:"${owner}",name:"${r}"){ref(qualifiedName:"refs/heads/main"){target{... on Commit{oid statusCheckRollup{state ${CONTEXTS}}}}}}`).join(' ')}}`;
  const { data } = JSON.parse((await run('gh', ['api', 'graphql', '-f', `query=${q}`], { timeout: 30000 })).stdout);
  return new Map(repos.map((r, i) => { const t = data?.[`r${i}`]?.ref?.target; return [r, { head: t?.oid || null, green: t?.statusCheckRollup?.state === 'SUCCESS' ? t.oid : null, failing: redChecks(t?.statusCheckRollup),
    passing: (t?.statusCheckRollup?.contexts?.nodes || []).filter(c => (c.conclusion || c.state) === 'SUCCESS').map(c => c.name || c.context) }]; }));
}

/** Open PRs with their changed files, per repo (W-471's duplicate re-check). */
export async function readOpenPrFiles(repos, owner, run = exec) {
  const out = {};
  for (const repo of repos) {
    const { stdout } = await run('gh', ['pr', 'list', '-R', `${owner}/${repo}`, '--state', 'open', '--limit', '200', '--json', 'url,author,createdAt,files'], { timeout: 60000, maxBuffer: 1 << 24 });
    out[repo] = JSON.parse(stdout).map(p => ({ url: p.url, author: p.author?.login, createdAt: p.createdAt, files: (p.files || []).map(f => f.path) }));
  }
  return out;
}

/** Everyone's open PRs per repo (projects phase D, read-only): author, branch, base, draft, and the Teamwork tasks named by its branch (tw-<id>) or body. */
export async function readTeamPrs(repos, owner, run = exec) {
  const out = [];
  for (const repo of repos) {
    const { stdout } = await run('gh', ['pr', 'list', '-R', `${owner}/${repo}`, '--state', 'open', '--limit', '300', '--json', 'number,title,url,author,headRefName,baseRefName,isDraft,body'], { timeout: 60000, maxBuffer: 1 << 25 });
    for (const p of JSON.parse(stdout)) out.push({ repo, url: p.url, number: p.number, title: p.title, author: p.author?.login || 'ghost', branch: p.headRefName, base: p.baseRefName, isDraft: !!p.isDraft,
      tasks: [...new Set([...(p.headRefName || '').matchAll(/tw-(\d+)/g), ...(p.body || '').matchAll(/teamwork\.com\/app\/tasks\/(\d+)/g)].map(m => m[1]))] });
  }
  return out;
}
