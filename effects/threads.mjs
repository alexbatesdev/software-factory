import { threadGate } from '../core/threads.mjs';
// The dashboard's Resolve button (Alex, 11-09): approve, check the thread on GitHub, resolve it, read it back.
const BY = 'Alex (dashboard)';

export async function resolveThreads(store, ids, gh, now, by = BY) {
  const out = [];
  for (const id of ids) {
    const append = (kind, payload = {}) => store.append({ kind, target: id, payload }, { now: now(), by: kind === 'thread_approve' ? by : 'factory (thread resolve)' });
    const result = status => { out.push({ id, status, detail: store.state.threads[id]?.detail || null }); };
    try {
      append('thread_approve');
      const t = store.state.threads[id];
      const before = await gh.thread(t.threadId);
      if (!before) { append('thread_op', { status: 'failed', detail: `GitHub has no review thread ${t.threadId}.` }); result('failed'); continue; }
      if (before.pr !== t.pr) { append('thread_op', { status: 'failed', detail: `${t.threadId} is on ${before.pr}, not ${t.pr}; nothing written.` }); result('failed'); continue; }
      if (!before.isResolved) await gh.resolveThread(t.threadId);
      const after = await gh.thread(t.threadId);
      append('thread_op', after?.isResolved ? { status: 'resolved', detail: before.isResolved ? 'Already resolved on GitHub.' : 'Resolved on GitHub (read back).' } : { status: 'failed', detail: 'GitHub still shows it unresolved after the call.' });
      result(store.state.threads[id].status);
    } catch (e) {
      if (store.state.threads[id]?.status === 'approved') append('thread_op', { status: 'failed', detail: e.message.slice(0, 300) });
      out.push({ id, status: 'failed', detail: e.message.slice(0, 300) });
    }
  }
  return out;
}

const AUTO = 'factory (auto: checks passed)';

/**
 * Requests whose thread was resolved on GitHub close as resolved; the rest are checked (the factory resolves
 * a thread once threadGate passes, and Alex's click stays the override). At most `limit` threads per call.
 */
export async function syncResolvedThreads(store, gh, now, { me, limit = 20, prState = () => null } = {}) {
  // A request on a PR that merged or closed is dismissed, with no GitHub read or write (Alex, 11-11).
  for (const t of Object.values(store.state.threads).filter(t => ['requested', 'failed'].includes(t.status))) {
    const st = prState(t.pr);
    if (['MERGED', 'CLOSED'].includes(st)) store.append({ kind: 'thread_op', target: t.id, payload: { status: 'dismissed', detail: `Dismissed: ${t.pr} was ${st.toLowerCase()} before it was resolved.` } }, { now: now(), by: 'factory (thread sync)' });
  }
  const open = Object.values(store.state.threads).filter(t => ['requested', 'failed'].includes(t.status)).slice(0, limit);
  const prFacts = new Map(); // one fix read per PR and commit, shared by its threads
  for (const t of open) {
    const th = await gh.threadFacts(t.threadId).catch(() => null);
    if (th?.isResolved) { store.append({ kind: 'thread_op', target: t.id, payload: { status: 'resolved', detail: 'Resolved on GitHub directly.' } }, { now: now(), by: 'factory (thread sync)' }); continue; }
    if (!th || t.status !== 'requested' || !me) continue;
    const key = `${t.pr} ${t.fixSha}`;
    if (t.fixSha && !prFacts.has(key)) prFacts.set(key, await gh.fixFacts(t.pr, t.fixSha).catch(() => undefined));
    const fix = t.fixSha ? prFacts.get(key) : null;
    if (fix === undefined) continue;
    const openQuestion = Object.entries(store.state.questions).find(([, q]) => q.status === 'open' && q.thread?.id === t.threadId)?.[0] || null;
    const gate = threadGate({ me, fixSha: t.fixSha, fixFiles: t.fixFiles }, { ...th, fix, openQuestion });
    if (JSON.stringify(t.checks?.failed) !== JSON.stringify(gate.failed)) store.append({ kind: 'thread_check', target: t.id, payload: gate }, { now: now(), by: 'factory (thread sync)' });
    if (!gate.ready) continue;
    await resolveThreads(store, [t.id], gh, now, AUTO);
    if (store.state.threads[t.id].status === 'resolved') store.append({ kind: 'event', target: t.work, payload: { type: 'note', text: `Review thread from ${t.reviewer} resolved by the factory (${t.id}): fix ${t.fixSha.slice(0, 7)} is on the PR and changes ${t.fixFiles ? `the files named for it (${t.fixFiles.map(f => f.path).join(', ')})` : "the thread's file"}, and nobody replied after us. A reviewer who disagrees reopens it. ${t.url}` } }, { now: now(), by: 'factory (thread sync)' });
  }
}
