// Review threads Alex resolves from the dashboard (11-09): a seat files a complete request, Alex clicks, the factory
// resolves it on GitHub itself. Kept apart from questions so they never crowd the TB stream.
const fail = msg => { throw new Error(msg); };
export const THREAD_KINDS = ['thread_request', 'thread_approve', 'thread_op', 'thread_check'];
const REQUIRED = ['work', 'threadId', 'url', 'reviewer', 'ask', 'resolution'];

/** Apply one thread row to state.threads in place; returns the RT id. */
export function foldThread(state, { kind, target, payload: p, ctx }) {
  if (kind === 'thread_request') {
    for (const k of REQUIRED) if (!p[k]) fail(`A resolve request needs "${k}".`);
    const w = state.work[p.work] || fail(`There is no work item ${p.work}.`);
    if (!w.links?.pr) fail(`${p.work} has no linked PR.`);
    // The id must be one the GitHub poll reported on this record, so the click can't resolve a stranger's thread.
    if (!(w.findings || []).some(f => f.source?.type === 'threads' && f.source.ids?.includes(p.threadId))) fail(`GitHub never reported thread ${p.threadId} on ${p.work}'s PR.`);
    const fixFiles = fixFilesOf(p.fixFiles);
    const dup = Object.entries(state.threads).find(([, t]) => t.threadId === p.threadId && t.status !== 'failed');
    // W-1056: a pending request takes the files its fix changed, so a fix in another file can still pass the gate.
    if (dup && dup[1].status === 'requested' && fixFiles) { state.threads[dup[0]] = { ...dup[1], fixFiles }; return dup[0]; }
    if (dup) fail(`${p.threadId} is already requested as ${dup[0]}.`);
    if (p.fixSha != null && !/^[0-9a-f]{7,40}$/i.test(p.fixSha)) fail('fixSha is the fix commit\'s SHA (7 to 40 hex characters).');
    const id = `RT-${state.nextThread++}`;
    state.threads[id] = { id, work: p.work, pr: w.links.pr, threadId: p.threadId, url: p.url, reviewer: p.reviewer, ask: String(p.ask).slice(0, 500), resolution: String(p.resolution).slice(0, 1000), fixSha: p.fixSha ? String(p.fixSha).toLowerCase() : null, ...(fixFiles && { fixFiles }), status: 'requested', from: ctx.by, at: ctx.now, approvedBy: null, approvedAt: null, detail: null };
    return id;
  }
  const t = state.threads[target] || fail(`There is no thread request ${target}.`);
  // The factory's last reading of the resolve checks (Alex, 11-20), shown on the dashboard.
  if (kind === 'thread_check') { state.threads[target] = { ...t, checks: { ready: !!p.ready, failed: p.failed || [], at: ctx.now } }; return target; }
  if (kind === 'thread_approve') {
    if (!['requested', 'failed'].includes(t.status)) fail(`${target} is ${t.status}.`);
    state.threads[target] = { ...t, status: 'approved', approvedBy: ctx.by, approvedAt: ctx.now };
  } else {
    // dismissed: its PR merged or closed, so there is nothing left to resolve (Alex, 11-11).
    if (!['resolved', 'failed', 'dismissed'].includes(p.status)) fail('A thread outcome is resolved, failed or dismissed.');
    state.threads[target] = { ...t, status: p.status, detail: p.detail || null, doneAt: ctx.now };
  }
  return target;
}

function fixFilesOf(list) {
  if (list == null) return null;
  if (!Array.isArray(list) || !list.length || list.length > 20) fail('fixFiles is a list of up to 20 {path, lines, why}.');
  return list.map(f => {
    for (const k of ['path', 'lines', 'why']) if (!String(f?.[k] ?? '').trim()) fail(`Each fixFiles entry needs "${k}": the file the fix changed, its lines, and why that settles the thread.`);
    return { path: String(f.path).trim(), lines: String(f.lines).slice(0, 100), why: String(f.why).slice(0, 500) };
  });
}

export const CODEX = 'chatgpt-codex-connector';

/**
 * Whether the factory may resolve a thread itself (Alex 12-02, W-747): from anyone, once we replied last and a fix commit
 * on the PR changes the thread's file, or every other file the request named for it (W-1056). No acceptance is needed; a reviewer who disagrees reopens it. A reply with no fix
 * commit stays open for Alex's click, and so does a thread whose question is still open as a TB.
 * @param facts {path, comments: [{by}], fix: {onPr, files} | null, openQuestion: TB-n | null}
 * @returns {ready, failed: [why]}
 */
export function threadGate({ me, fixSha, fixFiles = [] }, { path, comments = [], fix, openQuestion = null }) {
  const failed = [], mine = comments.some(c => c.by === me), last = comments.at(-1);
  if (!mine) failed.push("we haven't replied on the thread");
  else if (last.by !== me) failed.push(`${last.by} replied after us, so the thread is live again`);
  if (!fixSha) failed.push("no fix commit: a reply-only thread stays open for Alex's click");
  else if (!fix?.onPr) failed.push(`fix commit ${fixSha.slice(0, 7)} isn't on the PR`);
  else if (path && !fix.files.includes(path)) {
    const missing = fixFiles.map(f => f.path).filter(f => !fix.files.includes(f));
    if (!fixFiles.length) failed.push(`fix commit ${fixSha.slice(0, 7)} doesn't change ${path}, and the request names no other file it changed (fixFiles)`);
    else if (missing.length) failed.push(`fix commit ${fixSha.slice(0, 7)} doesn't change ${path} or the named ${missing.join(', ')}`);
  }
  if (openQuestion) failed.push(`its question ${openQuestion} is still open`);
  return { ready: !failed.length, failed };
}
