// Alex's support checkpoints (W-677): a support record moves past intake, root cause, ready and deploy only on his sign-off.
// Each checkpoint is an ask on the record; prod data is an exception he sends on himself (a prod-read ask), never routine.
import { createHash } from 'node:crypto';
import { sameSha } from './work.mjs';

const fail = msg => { throw new Error(msg); };

/** What each checkpoint ask must carry, as plain sentences the asker writes. */
export const CHECKPOINTS = {
  intake: { threadRead: 'the whole Teamwork thread read: description, every comment, the attachments named', facts: "the customer's stated facts, each a constraint the diagnosis must fit", hypothesis: "support's hunch, the first hypothesis to rule in or out (or \"none given\")" },
  'root-cause': { cause: 'the suspected cause, one sentence', evidence: "the evidence: code path with file:line, and what the customer's own reports and screenshots show. A fixture or spec we wrote is never proof of the customer's cause", unverified: 'what could not be verified without production data', alternatives: 'the other causes ruled out, and how', prodValues: 'values only production knows that the fix needs (which record, link, mode, field id, tenant setting): each becomes a named argument of a one-off task the deploying prod-access developer fills in: validated, dry run first, safe to run twice, and named with where to find it and the exact command in the PR rollout (W-689). "none" if the fix needs none' },
  ready: {},
  confirmed: { evidence: "who confirmed the customer's case is fixed after deploy (support or the customer on the task, or a prod-access dev), with the link" },
  'prod-read': { snippet: 'the exact read-only console snippet or SQL', meanings: 'what each possible result would mean for the diagnosis', for: 'who runs it: the prod-access developer on support this week' },
};

/** The answer keys every checkpoint ask has; only "a" passes it. */
export const checkpointOptions = cp => cp === 'prod-read'
  ? [{ key: 'a', text: "Sent to the prod-access developer; the result is in Alex's note" }, { key: 'b', text: "Don't send it" }]
  : [{ key: 'a', text: 'Signed off' }, { key: 'b', text: 'Send it back' }];

/** The checkpoint part of an ask's payload, validated; null for an ordinary question. */
export function checkpointAsk(a, w) {
  if (!a.checkpoint) return null;
  const need = CHECKPOINTS[a.checkpoint] || fail(`checkpoint is one of ${Object.keys(CHECKPOINTS).join(', ')}.`);
  if (!w) fail('A checkpoint is asked on a support record: give work.');
  if (a.audience || a.threadId) fail('A checkpoint goes to Alex only: no audience or threadId, nothing is posted outside the factory.');
  // A seat may send a detail as a list or an object: it is kept readable, never "[object Object]" (W-681).
  const text = v => typeof v === 'string' ? v.trim() : v == null ? '' : JSON.stringify(v, null, 2).replace(/^(\{\}|\[\]|null)$/, '');
  const details = a.details || {};
  const missing = Object.keys(need).filter(k => !text(details[k]));
  if (missing.length) fail(`A ${a.checkpoint} checkpoint needs details: ${missing.map(k => `${k} (${need[k]})`).join('; ')}.`);
  if (a.checkpoint === 'ready' && !w.head) fail('A ready checkpoint is asked on a PR head; this record has none yet.');
  return { checkpoint: a.checkpoint, details: Object.fromEntries(Object.keys(need).map(k => [k, text(details[k]).slice(0, 4000)])), ...(a.checkpoint === 'ready' && { head: w.head }) };
}

/** True once Alex signed off this checkpoint on the record (a ready one at that head); a withdrawn, superseded or sent-back one never counts. */
export const signedOff = (state, id, cp, { head } = {}) => Object.values(state.questions || {}).some(q =>
  q.work === id && q.checkpoint === cp && q.status === 'answered' && q.answer?.choice === 'a' && (!head || sameSha(q.head, head)));

/** The checkpoints Alex signs before this one, in his order: intake, root cause, then ready. */
export const BEFORE = { 'root-cause': ['intake'], ready: ['intake', 'root-cause'] };

/** W-685: the thread snapshot a supervisor hands its worker, and what the intake sign-off must cover. */
export function threadSnapshot(w, t) {
  const omitted = t.total > t.comments.length ? `\n\n**${t.total - t.comments.length} older comment(s) were not returned by the API.**` : '';
  const text = [`# ${w.id}: Teamwork task ${t.id} thread`, `${t.name}`, '', '## Description', t.description || '(empty)', '',
    `## Attachments named`, t.attachments.length ? t.attachments.map(a => `- ${a}`).join('\n') : '(none listed)', '',
    `## Comments (${t.comments.length}, oldest first)`, ...t.comments.map(c => `### Comment ${c.id} (${c.at}, user ${c.by})\n${c.body}`)].join('\n') + omitted;
  return { text, commentIds: t.comments.map(c => c.id), total: t.total, hash: createHash('sha1').update(text).digest('hex').slice(0, 12) };
}

/** The snapshot's comment ids an intake's threadRead doesn't name. */
export const unreadComments = (thread, threadRead) => (thread?.commentIds || []).filter(id => !String(threadRead || '').includes(id));
