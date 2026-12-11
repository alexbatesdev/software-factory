import { CODEX } from '../core/threads.mjs';
import { placeName, optionsOf } from '../core/questions.mjs';
// W-639 + W-640, one design (Alex 12-10): an open question is asked once where its owners decide it (its review thread,
// else the Teamwork task for product or the PR discussion for dev), and every teammate reply there goes to local-head.
// Posting needs config.decisionRouting; replies to questions already posted are always read. Whether a reply answers the
// question is an agent's call, never this code's (Alex, 11-21): "I've asked the customer" is a reply, not an answer.
const BY = 'factory (decision routing)';
export const JUDGE = 'local-head';
const bot = (login, me) => !login || login === me || login === CODEX || login === 'ghost' || /\[bot\]$/.test(login);
// Posted as Alex: no @mention pings anyone, and no local paths leave the machine.
const scrub = s => String(s || '').replace(/(~|\/Users\/[^\s/]+)\/\S+/g, '(a local file)').replace(/@([\w-]+)/g, '`@$1`').trim();
const twId = w => w?.source?.type === 'teamwork' && /^tw-(\d+)$/.exec(w.source.key || '')?.[1] || null;

export function questionBody(id, q, where = 'on this thread') {
  const opts = optionsOf(q.options).map(o => `- **${o.key}**: ${scrub(o.text)}${o.key === q.recommend ? ' (recommended)' : ''}`);
  return ['🤖', `**A decision for the team (${id})**`, '', scrub(q.title),
    ...(q.why ? ['', scrub(q.why)] : []), ...(opts.length ? ['', ...opts] : []), ...(q.recommendWhy ? ['', `Why the recommendation: ${scrub(q.recommendWhy)}`] : []),
    '', `Reply ${where}${opts.length ? ' with the option letter, or' : ' with'} your answer in words. If you need to check with someone first, say so here; the question stays open.`, '🤖'].join('\n');
}

// Each channel reads its comments as { id, by, at, body, url, mine, skip } and posts a body, returning its url when it has one.
const ghComment = me => c => ({ ...c, id: c.id || c.url, mine: c.by === me, skip: bot(c.by, me) });
const CHANNELS = {
  thread: { where: 'on this thread',
    usable: async ({ gh }, at) => { const t = await gh.thread(at.target); return !!t && t.pr === at.pr && !t.isResolved; },
    read: async ({ gh }, target, me) => (await gh.threadComments(target)).map(ghComment(me)),
    post: ({ gh }, target, body) => gh.replyThread(target, body) },
  pr: { where: 'here',
    read: async ({ gh }, target, me) => (await gh.prComments(target)).map(ghComment(me)),
    post: ({ gh }, target, body) => gh.prComment(target, body) },
  teamwork: { where: 'on this task', plain: true,
    read: async ({ tw }, target) => { const { me, comments } = await tw.comments(target);
      return comments.map(c => ({ ...c, mine: c.by === me, skip: c.by === me || !!c.sync || !String(c.body).trim(), by: `Teamwork user ${c.by}` })); },
    post: async ({ tw }, target, body) => { await tw.post(target, body); return null; } },
};

/** Where an unposted question is asked: its review thread when it came from one, else by audience; null stays on the dashboard. */
function placeOf(q, w) {
  if (q.thread) return { channel: 'thread', target: q.thread.id, pr: q.thread.pr };
  if (q.audience === 'product') { const t = twId(w); return t ? { channel: 'teamwork', target: t } : null; }
  if (q.audience === 'dev' && w?.links?.pr) return { channel: 'pr', target: w.links.pr, pr: w.links.pr };
  return null;
}

/**
 * Each new reply after our post is recorded on the question (and so is never PR feedback) and sent to local-head, which
 * records Alex's answers: it answers the question from the reply when it is one, or notes it on the record and leaves it open.
 */
function relayReplies(store, id, q, replies, place, now, log) {
  for (const r of replies.filter(r => !(q.replies || []).some(x => x.id === r.id))) {
    store.append({ kind: 'question_reply', target: id, payload: { id: r.id, by: String(r.by), body: String(r.body).slice(0, 2000), url: r.url || null, place } }, { now: now(), by: BY });
    store.append({ kind: 'message', payload: { to: JUDGE, work: q.work, about: { questionReply: `${id}/${r.id}` },
      text: `[software factory, automated, not Alex] ${r.by} replied to ${id} ("${String(q.title).slice(0, 120)}") on ${place}: "${String(r.body).slice(0, 1500)}" ${r.url || ''} Judge it: if it settles the question, \`answer\` ${id} (the option it picks, or none) with a note quoting it and naming ${r.by}. If it doesn't (unsure, asked someone else, a follow-up question), leave ${id} open and \`progress\` ${q.work} with what they said. Either way ack this message.` } }, { now: now(), by: BY });
    log(`${place}: ${r.by} replied to ${id}, sent to ${JUDGE} to judge`);
  }
}

export async function syncQuestionPosts(store, io, now, { me, enabled = false, prState = () => null, log = () => {} } = {}) {
  for (const [id, q] of Object.entries(store.state.questions)) {
    if (q.status !== 'open') continue;
    try {
      if (q.route) {
        const replies = (await CHANNELS[q.route.channel].read(io, q.route.target, me)).filter(c => c.at > q.route.postedAt && !c.skip).sort((a, b) => a.at.localeCompare(b.at));
        relayReplies(store, id, q, replies, placeName(q.route), now, log);
        continue;
      }
      const at = placeOf(q, store.state.work[q.work]), ch = at && CHANNELS[at.channel];
      if (!at || (at.pr && ['MERGED', 'CLOSED'].includes(prState(at.pr)))) continue;
      if (!enabled) { log(`decision routing (off): would ask ${id} on ${placeName(at)}`); continue; }
      if (ch.usable && !await ch.usable(io, at)) continue;
      // A post whose record didn't land (a crash in between) is found again rather than posted twice.
      const earlier = (await ch.read(io, at.target, me)).find(c => c.mine && c.body.includes(`(${id})`));
      const body = questionBody(id, q, ch.where);
      const url = earlier ? earlier.url || null : await ch.post(io, at.target, ch.plain ? body.replace(/\*\*/g, '') : body);
      store.append({ kind: 'question_route', target: id, payload: { channel: at.channel, target: at.target, url } }, { now: now(), by: BY });
      log(`decision routing: asked ${id} on ${placeName({ ...at, url })}`);
    } catch (e) { log(`decision routing ${id}: ${e.message}`); }
  }
}
