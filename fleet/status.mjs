// What a unit's pane is actually doing. herdr's agent_status is the agent's *turn* state: "done" means the
// turn ended, not that the assigned task finished. Pure functions; the herdr adapter supplies the inputs.

/**
 * Claude Code's footer lists running background jobs ("· 1 shell"). Read from herdr's own visible-screen read,
 * not a transcript. Returns {jobs: n}, or {jobs: null} when no footer is on screen (unknown, not zero).
 */
export function parseFooter(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  const footer = lines.reverse().find(l => /auto mode|⏵⏵|shift\+tab|bypass permissions|accept edits/i.test(l));
  if (!footer) return { jobs: null };
  const m = footer.match(/(\d+)\s+(?:background\s+)?shells?\b/i);
  const mode = [['auto', /auto mode on/i], ['bypassPermissions', /bypass permissions on/i], ['acceptEdits', /accept edits on/i], ['plan', /plan mode on/i]].find(([, re]) => re.test(footer))?.[0] || null;
  return { jobs: m ? Number(m[1]) : 0, ...(mode && { footerMode: mode }) };
}

// W-1049: herdr can call a pane blocked with no dialog showing (a banner, a relaunch); only a visible choice is one.
const DIALOG = /^\s*[❯›>]\s*1\.\s|Do you want to |Would you like to |esc to cancel/im;
// W-1287: Codex keeps working while a question waits under its output, behind "shift+← to answer".
const QUEUED_QUESTION = /^[^\n]*Queued follow-up inputs[\s\S]*\?\s*\d+\s+questions?\b[\s\S]*shift\+(?:←|left) to answer/im;
/** Whether the visible screen shows a dialog waiting on an answer. */
export const dialogOnScreen = text => DIALOG.test(String(text || '')) || QUEUED_QUESTION.test(String(text || ''));
/** The part of the screen that names the dialog: a queued question's block, not the output still scrolling above it. */
export const dialogText = text => String(text || '').match(QUEUED_QUESTION)?.[0] ?? String(text || '');

/**
 * W-1050: a Claude pane not in its expected permission mode (auto on the host, bypass in a sandbox), or null.
 * Plan mode is someone's deliberate choice, so it passes; an unknown mode passes too.
 */
export function wrongMode(a) {
  if (a?.agent !== 'claude') return null;
  const expected = a.sandbox ? 'bypassPermissions' : 'auto', mode = a.sandbox ? a.footerMode : a.permissionMode || a.footerMode;
  return mode && mode !== expected && mode !== 'plan' ? { mode, expected } : null;
}

// W-569: an agent whose login expired sits idle at this line, and every notice typed into it changes nothing.
const LOGIN = /Please run \/login|Login reached its time limit|Opening browser to sign in|OAuth token (has )?expired|Invalid API key|Not logged in|sbx login|codex login|Sign in with ChatGPT|Welcome to Codex/i;
/** The pane line asking for a login, or null. */
export function loginPrompt(text) {
  return String(text || '').split('\n').map(l => l.trim()).filter(Boolean).reverse().find(l => LOGIN.test(l)) || null;
}

/**
 * The state to show, combining the native turn state with the board's record of the unit's active work.
 * Never reports a task as done: completion comes only from a `done` report on the work record.
 */
export function agentState(a, { activeWork }) {
  const s = a.status;
  if (s === 'working') return { key: 'working', text: 'working' };
  if (s === 'blocked') return { key: 'blocked', text: 'blocked: waiting for a person at a dialog' };
  if (['done', 'idle'].includes(s)) {
    if (a.jobs > 0) return { key: 'waiting', text: `turn ended; ${a.jobs} background shell${a.jobs === 1 ? '' : 's'} still running` };
    if (activeWork > 0) return { key: 'turn-ended', text: `turn ended (herdr: ${s}); assigned work still active` };
    return { key: 'idle', text: 'idle' };
  }
  return { key: 'unknown', text: s || 'unknown' };
}

// The agreed herdr layout, also in ~/Code/CLAUDE.md ("The herdr layout").
export const BOARD_ACTIONS = 'Factory Actions';
export const SERVICES = 'Services';
export const RESERVED = ['Main', BOARD_ACTIONS, 'Terminals', SERVICES];
export const REVIEWS = 'Trusted reviews';
// A host stream's supervisor spawns one worker per job in a new tab of its own workspace (TB-159; W-357), so it has no Worker tab.
export const HOST = 'Host';
const BOARD_SPAWNED = /^triage-run\b/i;

/** Departures from the layout, one sentence each. Pure: callers pass herdr's workspaces and tabs and the labelled agents. */
export function layoutIssues({ workspaces, tabs, agents, units }) {
  const wsLabel = new Map(workspaces.map(w => [w.workspace_id, w.label]));
  const out = [];
  // The 3-pane limit keeps agent-built layouts readable; Alex arranges Terminals himself.
  for (const t of tabs.filter(t => t.pane_count > 3 && wsLabel.get(t.workspace_id) !== 'Terminals')) out.push(`${wsLabel.get(t.workspace_id) || t.workspace_id} tab "${t.label}" has ${t.pane_count} panes; the limit is 3.`);
  if (workspaces.some(w => w.label === 'Assistants')) out.push('An "Assistants" workspace exists; its sessions belong in Main.');
  for (const a of agents.filter(a => BOARD_SPAWNED.test(a.label) && a.workspace !== BOARD_ACTIONS)) out.push(`"${a.label}" was spawned by the factory but is in ${a.workspace || 'no workspace'}, not ${BOARD_ACTIONS}.`);
  for (const u of units.filter(u => u.paired !== 'layout' && u.supervisor?.workspace !== HOST)) out.push(`${u.name} isn't in its own workspace with Orchestrator and Worker tabs.`);
  for (const a of agents.filter(a => a.workspace === 'Terminals')) out.push(`Agent "${a.label}" is running in Terminals, which is Alex's space.`);
  return out;
}
