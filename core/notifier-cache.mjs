// What the notifier already told and woke, kept across factory restarts so a boot doesn't re-send it.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

export function loadNotifierCache(path) {
  try { const c = JSON.parse(readFileSync(path, 'utf8')); return { watches: c.watches || {}, woken: c.woken || {} }; }
  catch { return { watches: {}, woken: {} }; }
}

/** Writes only when something changed; returns the text written, to compare against next time. */
export function saveNotifierCache(path, { watches, woken }, last = '') {
  const text = JSON.stringify({ watches, woken });
  if (text === last) return last;
  writeFileSync(`${path}.tmp`, text); renameSync(`${path}.tmp`, path);
  return text;
}
