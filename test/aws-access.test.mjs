import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { openStore } from '../core/store.mjs';
import { createApi } from '../core/api.mjs';
import { obsHosts, obsRole, obsArgsRefusal } from '../core/aws-access.mjs';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Alex, 11-11 (W-420): AWS credentials reach a sandbox only when he runs bin/sbx-obs-creds, or the factory does after his approval.
const SUP = 'sup: stream-1', T = '2026-11-11T22:00:00.000Z', SB = 'herdr-claude-code-ad7960e5d7f2';
const config = { roles: { 'triage board worker': 'factory-developer' }, routing: { supervisors: { [SUP]: {} } }, aws: { sandbox: true } };
const SCRIPT = 'x\npermissions:\n  network:\n    allow:\n      - sts.us-east-1.amazonaws.com\n      - logs.us-east-1.amazonaws.com\n      - sentry.io\nYAML\n';
const ask = { work: 'W-1', sandbox: SB, why: 'Globex: read the Lever refusal in production logs' };

async function serve(host, now = () => T, cfg = config, obsDir) {
  const store = openStore(':memory:', { supervisors: [SUP] });
  store.append({ kind: 'create', payload: { title: 'Globex', stream: SUP } }, { now: T, by: 'test' });
  const server = http.createServer(createApi({ store, config: cfg, awsHost: host, now, obsDir }));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, seat) => { const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory': '1', ...(seat ? { 'x-seat': seat } : {}) }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  return { store, act: (args, seat = SUP, action = 'request_aws') => post('/api/actions', { action, args }, seat), decide: body => post('/api/aws-requests', body), board: async () => (await fetch(`${base}/api/board`)).json(), close: () => server.close() };
}

test('the AWS hosts come from the script itself, so the factory never keeps its own copy', () => {
  assert.deepEqual(obsHosts(SCRIPT), ['sts.us-east-1.amazonaws.com', 'logs.us-east-1.amazonaws.com', 'sentry.io']);
});

test("a supervisor asks; nothing runs until Alex approves; then the script runs with --name only, the hosts are allowed for that sandbox, and the grant's hour is on the record", async () => {
  const calls = [];
  const host = { script: async () => SCRIPT, creds: async (sb, s) => calls.push(['creds', sb, s === SCRIPT]), allow: async (sb, hosts) => calls.push(['allow', sb, hosts.length]) };
  const f = await serve(host);
  try {
    assert.equal((await f.act(ask))[0], 200);
    assert.equal((await f.act({ ...ask, sandbox: 'bad name;rm' }))[0], 400);
    assert.equal((await f.act(ask))[0], 400, 'one open request per sandbox');
    assert.deepEqual(calls, [], 'asking runs nothing');
    assert.deepEqual((await f.board()).awsRequests.map(r => [r.id, r.sandbox, r.status]), [['AR-1', SB, 'requested']]);
    const [code] = await f.decide({ ids: ['AR-1'], decision: 'approve' });
    assert.equal(code, 200);
    assert.deepEqual(calls, [['creds', SB, true], ['allow', SB, 3]]);
    const r = f.store.state.awsRequests['AR-1'];
    assert.deepEqual([r.status, r.expiresAt, r.approvedBy], ['granted', '2026-11-11T23:00:00.000Z', 'Alex (dashboard)']);
    assert.match(f.store.state.work['W-1'].updates.at(-1).text, /expires 23:00Z/);
    assert.ok(Object.values(f.store.state.messages).some(m => m.to === SUP && m.about?.awsGranted === 'AR-1'), 'the asker hears it is live');
  } finally { f.close(); }
});

test('a failed run shows why on the panel, naming the AWS login when that is the cause; declined requests say so on the record', async () => {
  const f = await serve({ script: async () => SCRIPT, creds: async () => { throw new Error('ERROR: refusing to run as this identity.'); }, allow: async () => assert.fail('no egress without credentials') });
  try {
    await f.act(ask);
    await f.decide({ ids: ['AR-1'], decision: 'approve' });
    const [r] = (await f.board()).awsRequests;
    assert.equal(r.status, 'failed');
    assert.match(r.detail, /aws sso login/);
    await f.act({ ...ask, sandbox: 'other-sandbox' });
    await f.decide({ ids: ['AR-2'], decision: 'decline', note: 'not needed' });
    assert.match(f.store.state.work['W-1'].updates.at(-1).text, /declined by Alex: not needed/);
  } finally { f.close(); }
});

test('only a stream supervisor asks, and the page lists requests with Approve and Decline', async () => {
  const { ROLES } = await import('../core/capabilities.mjs');
  assert.ok(ROLES['stream-supervisor'].includes('request_aws'));
  assert.ok(!ROLES['sbx-worker'].includes('request_aws'), 'a worker never asks for its own credentials');
  const page = readFileSync(new URL('../views/index.html', import.meta.url), 'utf8');
  assert.match(page, /AWS read access/);
  assert.match(page, /\/api\/aws-requests/);
});

test('the script runs with the configured AWS profile, and a login failure names the exact command (Alex, 11-11: NoCredentials on first Approve)', async () => {
  const seen = [];
  const f = await serve({ profile: 'Observer-Alex', script: async () => SCRIPT, creds: async () => { throw new Error('aws: [ERROR]: An error occurred (NoCredentials): Unable to locate credentials.'); }, allow: async () => {} });
  try {
    await f.act(ask);
    await f.decide({ ids: ['AR-1'], decision: 'approve' });
    assert.match(f.store.state.awsRequests['AR-1'].detail, /aws sso login --profile Observer-Alex/);
  } finally { f.close(); }
  const { obsAccess } = await import('../hosts/sbx.mjs');
  assert.equal(typeof obsAccess, 'function', 'built per profile');
  assert.equal(obsAccess('Observer-Alex').profile, 'Observer-Alex');
});

// W-744 (Alex 12-02): bin/obs runs on the host first, through Alex, an hour at a time; the sandbox path stays off.
const HOST_SCRIPT = `${SCRIPT}\nACCOUNT=610118882362\nROLE_ARN="arn:aws:iam::\${ACCOUNT}:role/ObservabilityReadOnly"\n`;
const hostAsk = { work: 'W-1', why: 'Noom: read the export failure in production logs' };
const offConfig = { ...config, aws: {} };

test('the role comes from bin/sbx-obs-creds itself', () => {
  assert.equal(obsRole(HOST_SCRIPT), 'arn:aws:iam::610118882362:role/ObservabilityReadOnly');
  assert.equal(obsRole('nothing here'), null);
});

test('with the sandbox path off, a sandbox request is refused and a host request goes to Alex', async () => {
  const f = await serve({}, () => T, offConfig);
  try {
    const [code, body] = await f.act(ask);
    assert.equal(code, 409);
    assert.match(body.error, /ask without sandbox/);
    assert.equal((await f.act(hostAsk))[0], 200);
    assert.equal((await f.act(hostAsk))[0], 400, 'one open host request per record');
    assert.deepEqual((await f.board()).awsRequests.map(r => [r.id, r.sandbox, r.status]), [['AR-1', null, 'requested']]);
  } finally { f.close(); }
});

test('a host grant mints the token and runs only reads, for an hour, with output in a file and only its path on the record', async () => {
  let clock = T; const calls = [], dir = mkdtempSync(join(tmpdir(), 'spamton-obs-test-'));
  const host = { script: async () => HOST_SCRIPT, mint: async (id, work, role) => calls.push(['mint', id, work, role]), creds: async () => assert.fail('no sandbox script on the host path'), allow: async () => assert.fail('no sandbox egress on the host path'),
    read: async (id, args) => { calls.push(['read', id, args]); return { out: 'PROD-LOG-LINE\n', err: '', failed: false }; } };
  const f = await serve(host, () => clock, offConfig, dir);
  const read = args => f.act({ work: 'W-1', args }, SUP, 'obs_read');
  try {
    await f.act(hostAsk);
    assert.equal((await read(['logs']))[0], 409, 'no reads before Alex approves');
    await f.decide({ ids: ['AR-1'], decision: 'approve' });
    assert.deepEqual(calls, [['mint', 'AR-1', 'W-1', 'arn:aws:iam::610118882362:role/ObservabilityReadOnly']]);
    assert.ok(Object.values(f.store.state.messages).some(m => m.to === SUP && /obs_read/.test(m.text)), 'the asker hears how to read');
    assert.equal((await read(['open', 'logs']))[0], 400, 'open drives a browser');
    assert.equal((await read(['logs', '--open']))[0], 400);
    const [code, body] = await read(['logs', '-e', 'us-prod', '-c', '123', '--since', '2h']);
    assert.equal(code, 200);
    assert.equal(body.output, 'PROD-LOG-LINE\n');
    assert.equal(statSync(body.path).mode & 0o777, 0o600);
    const notes = f.store.state.work['W-1'].updates.map(u => u.text).join('\n');
    assert.match(notes, /bin\/obs read 1 under AR-1/);
    assert.doesNotMatch(notes, /PROD-LOG-LINE/, 'production data stays out of the event store');
    clock = '2026-11-11T23:00:01.000Z';
    assert.equal((await read(['logs']))[0], 409, 'the grant ends after the hour');
    assert.equal(calls.filter(c => c[0] === 'read').length, 1);
  } finally { f.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('bin/obs args start with a read, so no flag can swallow the word that names it', () => {
  assert.equal(obsArgsRefusal(['logs', '--since', '2h', '--grep', 'Lever']), null);
  assert.match(obsArgsRefusal(['--grep', 'logs', 'open']), /isn't one of the reads/, 'bin/obs would run open here');
  assert.match(obsArgsRefusal(['debug', 'x']), /isn't one of the reads/);
  assert.match(obsArgsRefusal(['logs', '--tail']), /no --tail/);
  assert.match(obsArgsRefusal('logs'), /argument list/);
});

test("a re-request after a restart reads with the new grant's token, not the old one", async () => {
  const tokens = new Set(), dir = mkdtempSync(join(tmpdir(), 'spamton-obs-test-'));
  const host = { script: async () => HOST_SCRIPT, mint: async id => tokens.add(id), read: async id => { if (!tokens.has(id)) throw new Error(`no token for ${id}`); return { out: id, err: '', failed: false }; } };
  const f = await serve(host, () => T, offConfig, dir);
  try {
    await f.act(hostAsk); await f.decide({ ids: ['AR-1'], decision: 'approve' });
    tokens.clear();
    await f.act(hostAsk); await f.decide({ ids: ['AR-2'], decision: 'approve' });
    const [code, body] = await f.act({ work: 'W-1', args: ['logs'] }, SUP, 'obs_read');
    assert.equal(code, 200);
    assert.equal(body.output, 'AR-2');
  } finally { f.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('with the sandbox path off, an older sandbox request can be declined but not approved into its sandbox', async () => {
  const f = await serve({ script: async () => SCRIPT, creds: async () => assert.fail('the sandbox path is off'), allow: async () => assert.fail('the sandbox path is off') }, () => T, offConfig);
  try {
    f.store.append({ kind: 'aws_request', payload: ask }, { now: T, by: SUP });
    assert.equal((await f.decide({ ids: ['AR-1'], decision: 'approve' }))[0], 409);
    assert.equal((await f.decide({ ids: ['AR-1'], decision: 'decline' }))[0], 200);
  } finally { f.close(); }
});
