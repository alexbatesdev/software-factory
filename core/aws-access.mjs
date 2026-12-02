// Read-only AWS (Alex, 11-11, W-420): a seat asks, Alex approves on the dashboard, and the factory gets a one-hour
// ObservabilityReadOnly token. The host path (W-744, Alex 12-02) keeps it in the factory, which runs a seat's bin/obs
// reads; the sandbox path runs bin/sbx-obs-creds into one sandbox, off until Alex says the host path works.
const fail = msg => { throw new Error(msg); };
export const AWS_KINDS = ['aws_request', 'aws_decide', 'aws_op'];
export const TOKEN_MS = 3600000;
const SANDBOX = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** Apply one AWS-access row to state.awsRequests in place; returns the AR id. */
export function foldAwsRequest(state, { kind, target, payload: p, ctx }) {
  state.awsRequests ??= {}; state.nextAwsRequest ??= 1;
  if (kind === 'aws_request') {
    for (const k of ['work', 'why']) if (!String(p[k] ?? '').trim()) fail(`An AWS access request needs "${k}".`);
    if (p.sandbox && !SANDBOX.test(p.sandbox)) fail(`"${p.sandbox}" is not a sandbox name.`);
    if (!state.work[p.work]) fail(`There is no work item ${p.work}.`);
    // W-744: no sandbox means the host path, where the factory runs bin/obs itself; one open request per record there.
    const same = r => p.sandbox ? r.sandbox === p.sandbox : !r.sandbox && r.work === p.work;
    const open = Object.values(state.awsRequests).find(r => same(r) && ['requested', 'approved'].includes(r.status));
    if (open) fail(`${p.sandbox || p.work} already has ${open.id} waiting for Alex.`);
    const id = `AR-${state.nextAwsRequest++}`;
    state.awsRequests[id] = { id, work: p.work, sandbox: p.sandbox || null, why: String(p.why).slice(0, 1000), status: 'requested', from: ctx.by, at: ctx.now, approvedBy: null, approvedAt: null, expiresAt: null, detail: null };
    return id;
  }
  const r = state.awsRequests?.[target] || fail(`There is no AWS access request ${target}.`);
  if (kind === 'aws_decide') {
    // An expired grant can be renewed: a long investigation outlives the hour.
    const renew = r.status === 'granted' && Date.parse(ctx.now) >= Date.parse(r.expiresAt);
    if (!['requested', 'failed'].includes(r.status) && !renew) fail(`${target} is ${r.status}.`);
    state.awsRequests[target] = p.decision === 'approve' ? { ...r, status: 'approved', approvedBy: ctx.by, approvedAt: ctx.now, detail: null }
      : p.decision === 'decline' ? { ...r, status: 'declined', approvedBy: ctx.by, approvedAt: ctx.now, detail: p.note || null } : fail('A decision is approve or decline.');
  } else {
    if (r.status !== 'approved') fail(`${target} isn't approved.`);
    if (!['granted', 'failed'].includes(p.status)) fail('An AWS access outcome is granted or failed.');
    state.awsRequests[target] = { ...r, status: p.status, expiresAt: p.status === 'granted' ? new Date(Date.parse(ctx.now) + TOKEN_MS).toISOString() : r.expiresAt, detail: p.detail || null };
  }
  return target;
}

/** The AWS hosts bin/sbx-obs-creds lets bin/obs reach: the allow list in its kit template, read from the script itself. */
export function obsHosts(script) {
  const m = String(script).match(/\n\s*allow:\n((?:\s+- [^\n]+\n)+)/);
  return m ? m[1].split('\n').map(l => l.trim().replace(/^- /, '')).filter(Boolean) : [];
}

/** The role bin/sbx-obs-creds assumes, read from the script like its hosts. */
export function obsRole(script) {
  const acct = String(script).match(/\nACCOUNT=(\d+)/)?.[1], role = String(script).match(/:role\/([\w+=,.@-]+)"/)?.[1];
  return acct && role ? `arn:aws:iam::${acct}:role/${role}` : null;
}

/** A live host grant (W-744): the record's newest request that Alex approved and whose hour hasn't run out (a restart drops older tokens). */
export const hostGrant = (state, work, now) => Object.values(state.awsRequests || {}).filter(r => !r.sandbox && r.work === work && r.status === 'granted' && Date.parse(now) < Date.parse(r.expiresAt)).at(-1) || null;

// bin/obs subcommands that only print; `open` drives a browser on Alex's Mac, and debug and profile write files.
export const OBS_READS = ['env', 'logs', 'jobs', 'slowq', 'dbload', 'traces', 'trace', 'perf', 'issues', 'issue', 'sessions', 'session', 'vitals', 'raw'];
/** Why bin/obs args are refused, or null. The subcommand goes first, because bin/obs lets a flag swallow the word after it. */
export function obsArgsRefusal(args) {
  if (!Array.isArray(args) || !args.length || args.some(a => typeof a !== 'string')) return 'args is the bin/obs argument list, subcommand first, e.g. ["logs", "-c", "123", "--since", "2h"].';
  if (args.includes('--open')) return 'no --open: the reads run on the host, with no one at its browser.';
  if (args.includes('--tail')) return 'no --tail: it follows the log until the read times out.';
  return OBS_READS.includes(args[0]) ? null : `bin/obs ${args[0]} isn't one of the reads (subcommand first): ${OBS_READS.join(', ')}.`;
}

/**
 * Alex's decisions. `host` does the host-side work: script() → the script's text from built-rails origin/main,
 * creds(sandbox, script) runs it with --name only, allow(sandbox, hosts) adds a sandbox-scoped egress rule.
 */
export async function decideAwsRequests(store, ids, decision, note, host, now) {
  const by = { now: now(), by: 'Alex (dashboard)' }, out = [];
  for (const id of [...new Set(ids)]) {
    try {
      store.append({ kind: 'aws_decide', target: id, payload: { decision, note } }, by);
      const r = store.state.awsRequests[id];
      if (decision !== 'approve') { store.append({ kind: 'event', target: r.work, payload: { type: 'note', text: `AWS read access for ${r.sandbox} (${id}) declined by Alex${note ? `: ${note}` : ''}.` } }, by); out.push({ id, ok: true }); continue; }
      try {
        if (!host) throw new Error('this factory has no host runner');
        const script = await host.script();
        if (!r.sandbox) {
          const role = obsRole(script);
          if (!role) throw new Error("couldn't read the ObservabilityReadOnly role from bin/sbx-obs-creds");
          await host.mint(id, r.work, role);
        } else {
        const hosts = obsHosts(script);
        if (!hosts.length) throw new Error("couldn't read the AWS host list from bin/sbx-obs-creds");
        await host.creds(r.sandbox, script);
        await host.allow(r.sandbox, hosts);
        }
      } catch (e) {
        const login = /refusing to run as this identity|sso|expired|Unable to locate credentials|NoCredentials/i.test(e.message) ? ` The host AWS login looks missing or expired: run \`aws sso login${host?.profile ? ` --profile ${host.profile}` : ''}\`, then Retry.` : '';
        store.append({ kind: 'aws_op', target: id, payload: { status: 'failed', detail: `${e.message.slice(0, 400)}${login}` } }, by);
        out.push({ id, error: e.message }); continue;
      }
      store.append({ kind: 'aws_op', target: id, payload: { status: 'granted' } }, by);
      const until = store.state.awsRequests[id].expiresAt;
      if (!r.sandbox) {
        store.append({ kind: 'event', target: r.work, payload: { type: 'note', text: `bin/obs access on the host granted for ${r.work} (${id}, Alex approved): a one-hour ObservabilityReadOnly token the factory holds in memory, until ${until.slice(11, 16)}Z. Reads go through obs_read; ask again (request_aws) for another hour.` } }, by);
        store.append({ kind: 'message', payload: { to: r.from, work: r.work, about: { awsGranted: id }, text: `[software factory] bin/obs access for ${r.work} is live on the host (${id}) until ${until.slice(11, 16)}Z. Run reads with obs_read (work, args); each writes its output to a file you can copy into your worker's sandbox with bin/brief.mjs. Request again for another hour.` } }, by);
        out.push({ id, ok: true, expiresAt: until }); continue;
      }
      store.append({ kind: 'event', target: r.work, payload: { type: 'note', text: `AWS read access granted to ${r.sandbox} (${id}, Alex approved): ObservabilityReadOnly profile written into the sandbox and bin/obs's AWS hosts allowed for it. The token expires ${until.slice(11, 16)}Z; ask again (request_aws) for another hour.` } }, by);
      store.append({ kind: 'message', payload: { to: r.from, work: r.work, about: { awsGranted: id }, text: `[software factory] AWS read access for ${r.sandbox} is live (${id}), until ${until.slice(11, 16)}Z. Have the worker run bin/obs in the sandbox. Request again for another hour.` } }, by);
      out.push({ id, ok: true, expiresAt: until });
    } catch (e) { out.push({ id, error: e.message }); }
  }
  return out;
}
