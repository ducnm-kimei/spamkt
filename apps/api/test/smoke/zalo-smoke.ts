// DEV ONLY (S2-21d): the full-stack Zalo smoke driver of `make smoke-zalo` (scripts/smoke-zalo.sh).
// Runs in the Compose `tools` service (its spa_platform credential, as the test fixtures; the DEV
// database and Redis DB 0 by override; the gateway's volume at /zalodata) against the RUNNING dev
// stack of this Compose project (Caddy, api, worker) and its zalo-gateway in DB mode with the
// file-driven fake SDK (apps/zalo-gateway/src/testing/smoke-zca.ts, ZALO_SCRIPTED_SDK_DIR). The
// tenant is allowlisted in <control dir>/allow/ before anything else: the fake gateway runs no
// other tenant's account. No real Zalo, ever
// (invariant 10). Every product step goes through the real HTTP API of a fresh tenant:
//   1 setup     a new tenant through the real provision_tenant (test fixture: platform admin, plan)
//   2 login     the owner sets a password with the activation token, then logs in
//   3 connect   POST /channel-accounts for the first branch
//   4 qr        GET /channel-accounts/:id/qr shows the gateway's QR (gateway -> Redis -> api)
//   5 connected after the fake scan, /channel-accounts says `connected` (gateway status stream -> core)
//   6 inbound   one customer message from the fake SDK shows in /conversations (raw stream -> core)
//   7 reply     POST /conversations/:id/messages is accepted (202)
//   8 sent      that message reaches sendStatus `sent` (worker send queue -> gateway -> fake SDK)
// then (best effort) DELETE /channel-accounts/:id. Exit code: 0 passed, else SMOKE_EXIT[step]; the
// failing step and a stable reason go to stderr. Printed: step names, ids, HTTP statuses and error
// codes only; never the password, tokens, cookies or message text.
// SMOKE_MODE=e2e-setup (S2-22a, `make e2e-zalo`, scripts/smoke-zalo.sh --e2e): step 1 only, then the
// tenant's handoff `{ tenantId, host, email, activationToken }` goes to SMOKE_HANDOFF (an absolute
// file under the control directory, mode 0600, written then renamed into place) for the Playwright
// spec (scripts/e2e-zalo/), which reads and removes it and runs steps 2-8 in a browser. Nothing of
// the handoff is printed.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { createProvisionedTenant } from '../support/provisioned-tenant-fixture.js';
import { closeDatabase } from '../../src/platform/db/index.js';

export const SMOKE_EXIT = Object.freeze({
  setup: 10,
  login: 11,
  connect: 12,
  qr: 13,
  connected: 14,
  inbound: 15,
  reply: 16,
  sent: 17,
});
type Step = keyof typeof SMOKE_EXIT;

class StepError extends Error {
  constructor(
    readonly step: Step,
    readonly reason: string,
  ) {
    super(`${step}: ${reason}`);
  }
}

const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;
/** A whole number in [min, max] (digits only), else a setup failure naming the variable. */
const intEnv = (name: string, fallback: string, min: number, max: number) => {
  const v = env(name, fallback);
  const n = /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max))
    throw new StepError('setup', `${name} must be a whole number ${min}-${max}`);
  return n;
};
// Read when the run starts (inside its error handling), never at import.
let API_HOST = '';
let API_PORT = 0;
let CONTROL_DIR = '';
let ROOT_DOMAIN = '';
let TIMEOUT_MS = 0;
let MODE: '' | 'e2e-setup' = '';
let HANDOFF = '';
function readSettings(): void {
  API_HOST = env('SMOKE_API_HOST', 'caddy');
  API_PORT = intEnv('SMOKE_API_PORT', '80', 1, 65_535);
  CONTROL_DIR = env('SMOKE_CONTROL_DIR', '/zalodata/scripted-zca');
  ROOT_DOMAIN = env('TENANT_ROOT_DOMAIN', 'spa.localhost');
  TIMEOUT_MS = intEnv('SMOKE_STEP_TIMEOUT_S', '60', 1, 600) * 1000;
  const mode = env('SMOKE_MODE', '');
  if (mode !== '' && mode !== 'e2e-setup')
    throw new StepError('setup', 'SMOKE_MODE must be empty or e2e-setup');
  MODE = mode === 'e2e-setup' ? 'e2e-setup' : '';
  HANDOFF = env('SMOKE_HANDOFF', '');
  if (MODE === 'e2e-setup') {
    const inside = resolve(CONTROL_DIR) + '/';
    if (!isAbsolute(HANDOFF) || resolve(HANDOFF) !== HANDOFF || !HANDOFF.startsWith(inside))
      throw new StepError(
        'setup',
        'SMOKE_HANDOFF must be an absolute file under the control directory',
      );
  }
}

interface Reply {
  status: number;
  body: unknown;
}

/** One request to Caddy as the tenant's own page would send it (Host, same Origin, JSON). */
function call(
  host: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  token?: string,
): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { host, accept: 'application/json' };
  if (method !== 'GET') {
    headers.origin = `http://${host}`;
    headers['sec-fetch-site'] = 'same-origin';
    headers['content-length'] = String(payload === undefined ? 0 : Buffer.byteLength(payload));
    if (payload !== undefined) headers['content-type'] = 'application/json';
  }
  if (token) headers.authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    const req = request(
      { host: API_HOST, port: API_PORT, path: `/api${path}`, method, headers, timeout: 10_000 },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', reject);
    req.end(payload);
  });
}

/** The problem code of an error reply, else the status alone (never a body field with data). */
const why = (r: Reply) => {
  const code = (r.body as { code?: unknown } | null)?.code;
  return `HTTP ${r.status}${typeof code === 'string' ? ` ${code}` : ''}`;
};

async function expectStatus(step: Step, reply: Promise<Reply>, status: number) {
  let r: Reply;
  try {
    r = await reply;
  } catch (err) {
    throw new StepError(step, err instanceof Error ? err.message : 'HTTP_ERROR');
  }
  if (r.status !== status) throw new StepError(step, `${why(r)} (expected ${status})`);
  return r.body as Record<string, unknown>;
}

/** Polls `probe` until it returns a value; the last observation is the failure reason. */
async function until<T>(step: Step, probe: () => Promise<T | string>): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    let last: string;
    try {
      const v = await probe();
      if (typeof v !== 'string') return v;
      last = v;
    } catch (err) {
      last = err instanceof StepError ? err.reason : err instanceof Error ? err.message : 'error';
    }
    if (Date.now() > deadline)
      throw new StepError(step, `timeout after ${TIMEOUT_MS / 1000} s: ${last}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const say = (step: string, detail = '') =>
  process.stdout.write(`smoke-zalo: ok ${step}${detail && ` (${detail})`}\n`);
type Item = Record<string, unknown>;
const items = (body: Record<string, unknown>) => (body.items as Item[] | undefined) ?? [];

/** e2e-setup: the browser spec's one-time handoff (never printed), renamed into place. */
function writeHandoff(data: {
  tenantId: string;
  host: string;
  email: string;
  activationToken: string;
}) {
  try {
    mkdirSync(dirname(HANDOFF), { recursive: true });
    const next = `${HANDOFF}.tmp`;
    writeFileSync(next, JSON.stringify(data), { mode: 0o600 });
    renameSync(next, HANDOFF);
  } catch {
    throw new StepError('setup', 'cannot write the e2e handoff file');
  }
}

/** Resolves `true` after all eight steps, `false` after the e2e setup alone. */
async function run(): Promise<boolean> {
  readSettings();
  // 1 setup: a tenant of its own every run (no branch limit, no leftover account in the way).
  const email = `smoke-${uuidv7()}@example.vn`;
  let tenant: Awaited<ReturnType<typeof createProvisionedTenant>>;
  try {
    tenant = await createProvisionedTenant({
      name: 'Spa smoke',
      ownerEmail: email,
      rootDomain: ROOT_DOMAIN,
    });
  } catch (err) {
    throw new StepError('setup', `provision failed: ${(err as { code?: string }).code ?? 'error'}`);
  }
  const host = tenant.domain;
  // The fake-SDK gateway runs only allowlisted tenants: never a real (test) account of this DB.
  try {
    writeFileSync(join(CONTROL_DIR, 'allow', tenant.tenantId), '');
  } catch {
    throw new StepError('setup', `cannot allowlist the tenant under ${CONTROL_DIR}/allow`);
  }
  if (MODE === 'e2e-setup') {
    writeHandoff({
      tenantId: tenant.tenantId,
      host,
      email,
      activationToken: tenant.activation.token,
    });
    say('setup', `tenant ${tenant.tenantId}, host ${host}`);
    return false; // steps 2-8 run in the browser (scripts/e2e-zalo/zalo-connect-reply.spec.mjs)
  }
  say('setup', `tenant ${tenant.tenantId}, host ${host}`);

  // 2 login: the activation link sets the password, then the real login issues the access token.
  const password = `Smoke-${randomBytes(12).toString('base64url')}!`;
  await expectStatus(
    'login',
    call(host, 'POST', '/auth/credential-token/consume', {
      token: tenant.activation.token,
      newPassword: password,
    }),
    204,
  );
  const login = await expectStatus(
    'login',
    call(host, 'POST', '/auth/login', { identifier: email, password }),
    200,
  );
  const token = login.accessToken;
  if (typeof token !== 'string')
    throw new StepError('login', `no access token (${String(login.status)})`);
  say('login');

  // 3 connect: the first branch's Zalo account.
  const branches = await expectStatus(
    'connect',
    call(host, 'GET', '/branches', undefined, token),
    200,
  );
  const branchId = items(branches)[0]?.id;
  if (typeof branchId !== 'string') throw new StepError('connect', 'no branch');
  const account = await expectStatus(
    'connect',
    call(host, 'POST', '/channel-accounts', { branchId }, token),
    201,
  );
  const accountId = String(account.id);
  say('connect', `channel account ${accountId}`);

  try {
    // 4 qr: the gateway forked the fake-SDK child, which put a QR in Redis for the api to show.
    await until('qr', async () => {
      const r = await expectStatus(
        'qr',
        call(host, 'GET', `/channel-accounts/${accountId}/qr`, undefined, token),
        200,
      );
      return r.qr ? true : `no QR yet (sessionState ${String(r.sessionState)})`;
    });
    say('qr');

    // 5 connected: the fake phone scans; the status travels gateway -> core stream -> api.
    const dir = join(CONTROL_DIR, accountId);
    if (!existsSync(dir)) throw new StepError('qr', `control directory missing: ${dir}`);
    writeFileSync(join(dir, 'scan'), '');
    await until('connected', async () => {
      const list = await expectStatus(
        'connected',
        call(host, 'GET', '/channel-accounts', undefined, token),
        200,
      );
      const a = items(list).find((i) => i.id === accountId);
      return a?.sessionState === 'connected' ? true : `sessionState ${String(a?.sessionState)}`;
    });
    say('connected');

    // 6 inbound: one customer message (synthetic uid and text).
    const uid = `9${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
    const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
    const text = `smoke inbound ${uuidv7()}`;
    const next = join(dir, `inbound-${msgId}.json.tmp`);
    writeFileSync(next, JSON.stringify({ msgId, uid, text }));
    // Renamed into place: the fake SDK never reads a half-written file.
    renameSync(next, join(dir, `inbound-${msgId}.json`));
    const { conversationId } = await until('inbound', async () => {
      const list = await expectStatus(
        'inbound',
        call(host, 'GET', '/conversations', undefined, token),
        200,
      );
      const c = items(list).find((i) => i.channelAccountId === accountId);
      if (!c) return 'no conversation yet';
      const page = await expectStatus(
        'inbound',
        call(host, 'GET', `/conversations/${String(c.id)}/messages`, undefined, token),
        200,
      );
      const seen = items(page).some((m) => m.direction === 'inbound' && m.text === text);
      return seen ? { conversationId: String(c.id) } : 'conversation without the message yet';
    });
    say('inbound', `conversation ${conversationId}`);

    // 7 reply, 8 sent.
    const externalMessageId = uuidv7();
    const queued = await expectStatus(
      'reply',
      call(
        host,
        'POST',
        `/conversations/${conversationId}/messages`,
        { externalMessageId, text: 'smoke reply' },
        token,
      ),
      202,
    );
    const messageId = String(queued.id);
    say('reply', `message ${messageId}`);
    await until('sent', async () => {
      const page = await expectStatus(
        'sent',
        call(host, 'GET', `/conversations/${conversationId}/messages`, undefined, token),
        200,
      );
      const mine = items(page).filter((m) => m.externalMessageId === externalMessageId);
      if (mine.length > 1)
        throw new StepError('sent', `${mine.length} rows for one send (echo not matched)`);
      const status = mine[0]?.sendStatus;
      if (status === 'failed' || status === 'unknown')
        throw new StepError('sent', `sendStatus ${status} (${String(mine[0]?.sendError)})`);
      return status === 'sent' ? true : `sendStatus ${String(status)}`;
    });
    say('sent');
  } finally {
    // Best effort: a removed account is no longer run by the gateway on the next smoke.
    await call(host, 'DELETE', `/channel-accounts/${accountId}`, undefined, token).catch(
      () => null,
    );
  }
  return true;
}

try {
  // e2e-setup is only the first step: scripts/smoke-zalo.sh --e2e reports the whole run.
  if (await run()) process.stdout.write('smoke-zalo: PASSED\n');
  process.exitCode = 0;
} catch (err) {
  if (err instanceof StepError) {
    process.stderr.write(`smoke-zalo: FAILED at ${err.step}: ${err.reason}\n`);
    process.exitCode = SMOKE_EXIT[err.step];
  } else {
    process.stderr.write(`smoke-zalo: FAILED: ${err instanceof Error ? err.name : 'error'}\n`);
    process.exitCode = 1;
  }
} finally {
  await closeDatabase().catch(() => undefined);
}
