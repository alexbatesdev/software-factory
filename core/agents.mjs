// The one module that names agents (W-891): a seat's agent comes from config, and every rule that depends on it reads it here.
export const AGENTS = ['claude', 'codex'];
export const AGENT_NAME = { claude: 'Claude', codex: 'Codex' };

/** The stream a label belongs to: a supervisor label itself, or the stream whose sbx worker it is; null for anything else. */
const streamOf = (supervisors = {}, label) => Object.hasOwn(supervisors, label) ? label : Object.keys(supervisors).find(k => supervisors[k]?.worker === label) || null;

/** The agent a stream's worker runs (`routing.supervisors[stream].agent`, default claude). */
export const streamAgent = (supervisors = {}, label) => supervisors[streamOf(supervisors, label)]?.agent || 'claude';
export const isCodex = (supervisors, label) => streamAgent(supervisors, label) === 'codex';

/** The agent internal reviews run on (config.reviewAgent, default claude: W-556). */
export const reviewAgent = cfg => cfg?.reviewAgent || 'claude';

/** Whether a stream, or its worker, may take an internal review. A label that is no stream's (a trusted reviewer, a host job worker) isn't refused here. */
export const takesReview = (cfg, supervisors, label) => !streamOf(supervisors, label) || streamAgent(supervisors, label) === reviewAgent(cfg);
