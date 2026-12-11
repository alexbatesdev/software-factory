// Re-requesting a reviewer (Alex, 11-11, W-426): once the author has answered everything a non-approving human reviewer
// said and the head has moved past their review, the board re-requests them, once per round. Approvers and bots are
// left alone. Open threads don't block, and only fixed concerns count: every answer cites a commit made after their
// review, so a "no change" reply (declined, explained, a question back) leaves them for a person (Alex 12-04, W-816). Pure: the server reads GitHub, makes the request, and records it.
import { TERMINAL } from './work.mjs';

const citesFix = (text, fixes) => [...String(text || '').matchAll(/\b[0-9a-f]{7,40}\b/g)].some(m => fixes.some(c => c.sha.startsWith(m[0])));

/**
 * @param opts {now, maxAgeMs, coolMs, limit}: a round older than maxAgeMs is left alone (Alex, 11-11: recent reviews only);
 *   one newer than coolMs waits (W-816); at most limit re-requests, oldest review first
 *   skipped (optional array) collects {work, pr, reviewer, reviewAt, why} for a reviewer left alone because an answer is missing
 * @param works state.work @param prs [{url, author, head, isDraft, reviews: [{by, state, at, commit, bot, body}], threads: [{by, at, resolved, lastBy, lastBody}], comments: [{by, at, body}], commits: [{sha, at}], requested: [login]}]
 * @returns [{work, pr, reviewer, head, reviewAt, state}]
 */
export function rerequestPlan(works, prs, { now = Date.now(), maxAgeMs = Infinity, coolMs = 0, limit = Infinity, skipped = [] } = {}) {
  const out = [];
  for (const p of prs) {
    const w = Object.values(works).find(x => x.links?.pr === p.url && !TERMINAL.includes(x.phase));
    if (!w || p.isDraft) continue;
    const latest = new Map(), prior = new Map();
    for (const r of [...p.reviews].sort((a, b) => a.at.localeCompare(b.at))) if (!r.bot) { if (latest.has(r.by)) prior.set(r.by, latest.get(r.by)); latest.set(r.by, r); }
    for (const [by, r] of latest) {
      if (now - Date.parse(r.at) > maxAgeMs || now - Date.parse(r.at) < coolMs) continue;
      if (by === p.author || r.state === 'APPROVED' || r.commit === p.head || (p.requested || []).includes(by)) continue;
      // Everything they said needs an answer from the author first (W-521): no thread of theirs whose last word isn't the
      // author's, no review body without an author comment after it, no PR comment of theirs after the author's last one.
      // Each thread is judged by the round that opened it (W-1061): an earlier round's was judged when the reviewer came
      // back, so it needs only the author's last word; the latest round's must cite a fix made after it. No open time: latest round.
      const fixes = (p.commits || []).filter(c => c.at > r.at), roundStart = prior.get(by)?.at || '';
      const skip = why => skipped.push({ work: w.id, pr: p.url, reviewer: by, reviewAt: r.at, why });
      const theirs = (p.threads || []).filter(t => t.by === by);
      if (theirs.some(t => (t.lastBy || t.by) !== p.author)) { skip('a thread of theirs has no reply from the author'); continue; }
      if (theirs.some(t => !(t.at && t.at <= roundStart) && !citesFix(t.lastBody, fixes))) { skip('a latest-round thread reply cites no commit made after their review'); continue; }
      const answer = (p.comments || []).filter(c => c.by === p.author).sort((a, b) => a.at.localeCompare(b.at)).at(-1), mine = answer?.at || '';
      if (String(r.body || '').trim() && !(mine > r.at && citesFix(answer.body, fixes))) { skip('their review body has no author comment after it citing a later commit'); continue; }
      if ((p.comments || []).some(c => c.by === by && c.at > mine)) { skip('they commented after the author\'s last comment'); continue; }
      if ((w.rerequests || []).some(x => x.reviewer === by && x.reviewAt === r.at)) continue;
      out.push({ work: w.id, pr: p.url, reviewer: by, head: p.head, reviewAt: r.at, state: r.state });
    }
  }
  return out.sort((a, b) => a.reviewAt.localeCompare(b.reviewAt)).slice(0, limit);
}
