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
//   9 profile   (S15-09e) the fake SDK's `profiles.json` gives the inbound uid a synthetic phone,
//               so within 10 s the uid's customer holds a `phone` identity (read through withTenant;
//               the phone is never printed). Runs only when the driver wrote that file (smoke mode).
//  10 lookup    (S11-01c) the core's phone-lookup client for the run's account: the fake SDK's
//               `lookups.json` scripts a synthetic non-+84 number, which must come back `found` with
//               the scripted uid and globalId within the client's deadline (else exit 19). Smoke mode
//               only; the number and ids are never printed, and the file is removed.
//  11 account   (S11-08c) the customer portal over the real stack: the owner enables the portal with
//               this account as sender, `POST /portal/auth/start` sends a verification code through
//               the send queue and the fake SDK, which writes it to the dev-only `portal-codes.jsonl`
//               (anchor-only, 0600); the driver reads it, verifies, registers, calls `/portal/me`,
//               logs out, and checks the code never reached `channel_events_raw` or `messages`
//               (the echo is stored masked). Smoke mode only; phone, code, ticket and cookie are
//               never printed, and the files are removed. scripts/smoke-zalo.sh then greps the
//               gateway/worker/api logs for the code (exit 101).
// then (best effort) DELETE /channel-accounts/:id. Exit code: 0 passed, else SMOKE_EXIT[step]; the
// failing step and a stable reason go to stderr. Printed: step names, ids, HTTP statuses and error
// codes only; never the password, tokens, cookies or message text.
// SMOKE_MODE=e2e-setup (S2-22a, `make e2e-zalo`, scripts/smoke-zalo.sh --e2e): step 1 only, then the
// tenant's handoff `{ tenantId, host, email, activationToken }` goes to SMOKE_HANDOFF (an absolute
// file under the control directory, mode 0600, written then renamed into place) for the Playwright
// spec (scripts/e2e-zalo/), which reads and removes it and runs steps 2-8 in a browser. Nothing of
// the handoff is printed.
// SMOKE_MODE=e2e-setup-s3 (S3-20h, `make e2e-zalo`): steps 1-5 through the same HTTP calls (owner
// connects the fake account), then `staff`: Sale A, Sale B (system role Sale) and a manager (system
// role Quản lý) at the first branch, each invited with POST /users (its one-time activation link)
// and given a random password with POST /auth/credential-token/consume; then `device`: Sale A logs
// in and registers one synthetic push endpoint (POST /push/subscriptions; smoke-zalo.sh has already
// replaced the dev worker by the recording e2e worker, plan D9, so it is never called). The S3
// handoff `{ tenantId, host, accountId, owner, saleA, saleB, manager, endpointHash }` goes to
// SMOKE_HANDOFF like the S2 one. Any failure of this mode exits 20 with the sub-step's name
// (setup, login, connect, qr, connected, staff, device); passwords, tokens and emails are never
// printed.
// SMOKE_MODE=e2e-setup-s4 (S4-16f): the same fresh-tenant and connected-account steps, then an owner
// provisions Manager, Sale A and two KTVs; enables public booking; creates a service, room, branch hours
// and both KTV skills through the real HTTP API; registers Sale A's synthetic push device; and seeds one
// fake inbound customer message assigned to Sale A. Its handoff carries only the browser inputs
// (tenantId, host, accountId, owner, manager, saleA, ktv, otherKtv, serviceName, endpointHash) and is consumed
// by the S4 booking spec. Any setup failure exits 30; passwords, tokens and emails are never printed.
// SMOKE_MODE=e2e-setup-s5b (S5-16e): the S4 setup (connected scripted account, assigned inbound thread,
// manager, Sale A, technicians with the service skill), plus one shift template; `use_shifts` stays
// off and no shift or leave exists (the spec does those through the UI). The handoff keeps every S4 key
// and adds date (Vietnam tomorrow), templateName, templateId. Any setup failure exits 50.
// SMOKE_MODE=e2e-setup-s5 (S5-13d): a fresh tenant and owner login only (no Zalo account is connected).
// The owner creates two roles (own-only, view-only), four staff (KTV An/Binh/Chi, a view-only
// receptionist), a service with skills, shift templates and day shifts two Vietnam days ahead, and four
// appointments, all through the real HTTP API. The handoff (tenantId, host, date, owner, persons,
// appts) is consumed by the S5 schedule spec. Any setup failure exits 40; secrets are never printed.
// SMOKE_MODE=e2e-setup-s6 (S6-15f): a fresh tenant with a campaign-enabled plan, a connected fake
// account, a manager, Sale A and one inbound customer thread assigned to Sale A. The conversation
// is marked done and two days old through withTenant; no staff message is sent. The private handoff
// (tenantId, host, accountId, conversationId, customerId, customerUid, owner, manager, saleA) is left
// for the S6 campaign spec, which removes the account. Any setup failure exits 60.
import { createECDH, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  CUSTOMER_IMPORT_HEADERS,
  PLAN_FEATURE_CAMPAIGN,
  PLAN_FEATURE_CUSTOMER_APP,
  PLAN_FEATURE_INVENTORY,
  PORTAL_CODE_ANCHOR,
  PORTAL_CODE_MASK,
  PORTAL_SESSION_COOKIE,
  maskPhone,
  portalSettingsBodySchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createProvisionedTenant, createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { requestPhoneLookup } from '../../src/modules/channel/phone-lookup.client.js';
import { CUSTOMER_EXPORT_HEADERS } from '../../src/modules/customer/customer-export.job.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { writeXlsx } from '../../src/platform/xlsx/write.js';
import { inventoryE2eFixture } from './inventory-e2e.fixture.js';
import { s12E2eFixture } from './s12-e2e.fixture.js';
import { parseS24Handoff, s24E2eFixture } from './s24-e2e.fixture.js';
import { leakPattern, runS24Verify } from './s24-e2e.isolation.js';
import { runS24Scenarios } from './s24-e2e.scenarios.js';
import { parseS25Handoff, runS25Scenarios } from './s25-e2e.scenarios.js';
import {
  isSmokeMode,
  S3_SETUP_EXIT,
  S4_SETUP_EXIT,
  S5_SETUP_EXIT,
  S5B_SETUP_EXIT,
  S6_SETUP_EXIT,
  S7_SETUP_EXIT,
  S7_ADVANCE_EXIT,
  S7_VERIFY_EXIT,
  S8_SETUP_EXIT,
  S12_SETUP_EXIT,
  S24_SETUP_EXIT,
  S24_VERIFY_EXIT,
  S24_RUN_EXIT,
  S25_RUN_EXIT,
  S25_SETUP_EXIT,
  setupFailureExitCode,
  type SmokeMode,
} from './smoke-mode.js';
export { S3_SETUP_EXIT, S4_SETUP_EXIT, S5_SETUP_EXIT, S5B_SETUP_EXIT, S6_SETUP_EXIT };

export const SMOKE_EXIT = Object.freeze({
  setup: 10,
  login: 11,
  connect: 12,
  qr: 13,
  connected: 14,
  inbound: 15,
  reply: 16,
  sent: 17,
  profile: 18,
  lookup: 19,
  account: 100,
});
type Step =
  | keyof typeof SMOKE_EXIT
  | 'staff'
  | 'device'
  | 's4-setup'
  | 's5-setup'
  | 's5b-setup'
  | 's6-setup'
  | 's7-setup'
  | 's7-advance'
  | 's7-verify'
  | 's8-setup'
  | 's12-setup'
  | 's24-setup'
  | 's24-run'
  | 's24-verify'
  | 's25-setup'
  | 's25-run';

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
let MODE: SmokeMode = '';
let HANDOFF = '';
function readSettings(): void {
  // The mode first: setup-mode failures are reported with their setup exit code from here on.
  const mode = env('SMOKE_MODE', '');
  if (!isSmokeMode(mode)) throw new StepError('setup', 'SMOKE_MODE is invalid');
  MODE = mode;
  API_HOST = env('SMOKE_API_HOST', 'caddy');
  API_PORT = intEnv('SMOKE_API_PORT', '80', 1, 65_535);
  CONTROL_DIR = env('SMOKE_CONTROL_DIR', '/zalodata/scripted-zca');
  ROOT_DOMAIN = env('TENANT_ROOT_DOMAIN', 'spa.localhost');
  TIMEOUT_MS = intEnv('SMOKE_STEP_TIMEOUT_S', '60', 1, 600) * 1000;
  HANDOFF = env('SMOKE_HANDOFF', '');
  if (MODE !== '') {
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
  /** `Set-Cookie` values (S11-08c); a session secret, never printed. */
  cookies: string[];
}

/** One request to Caddy as the tenant's own page would send it (Host, same Origin, JSON). */
function call(
  host: string,
  method: 'GET' | 'POST' | 'DELETE' | 'PATCH' | 'PUT',
  path: string,
  body?: unknown,
  token?: string,
  extraHeaders?: Record<string, string>,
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
  if (extraHeaders) Object.assign(headers, extraHeaders);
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
          resolve({
            status: res.statusCode ?? 0,
            body: parsed,
            cookies: res.headers['set-cookie'] ?? [],
          });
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
async function until<T>(
  step: Step,
  probe: () => Promise<T | string>,
  timeoutMs = TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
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
      throw new StepError(step, `timeout after ${timeoutMs / 1000} s: ${last}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const say = (step: string, detail = '') =>
  process.stdout.write(`smoke-zalo: ok ${step}${detail && ` (${detail})`}\n`);
type Item = Record<string, unknown>;
const items = (body: Record<string, unknown>) => (body.items as Item[] | undefined) ?? [];

/** e2e-setup(-s3): a browser spec's one-time handoff (never printed), renamed into place. */
function writeHandoff(step: Step, data: object) {
  try {
    mkdirSync(dirname(HANDOFF), { recursive: true });
    const next = `${HANDOFF}.tmp`;
    writeFileSync(next, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    renameSync(next, HANDOFF);
  } catch {
    throw new StepError(step, 'cannot write the e2e handoff file');
  }
}

const newPassword = () => `Smoke-${randomBytes(12).toString('base64url')}!`;

/** 1 setup: a tenant of its own every run (no branch limit, no leftover account in the way). */
async function setupTenant(
  options: { campaign?: boolean; inventory?: boolean; customerApp?: boolean } = {},
) {
  const email = `smoke-${uuidv7()}@example.vn`;
  let tenant: Awaited<ReturnType<typeof createProvisionedTenant>>;
  try {
    tenant = await createProvisionedTenant({
      name: 'Spa smoke',
      ownerEmail: email,
      rootDomain: ROOT_DOMAIN,
      ...(options.campaign || options.inventory || options.customerApp
        ? {
            planId: await createTestPlan(3, 10, {
              features: [
                ...(options.inventory ? [PLAN_FEATURE_INVENTORY] : []),
                ...(options.campaign ? [PLAN_FEATURE_CAMPAIGN] : []),
                ...(options.customerApp ? [PLAN_FEATURE_CUSTOMER_APP] : []),
              ],
            }),
          }
        : {}),
    });
  } catch (err) {
    throw new StepError('setup', `provision failed: ${(err as { code?: string }).code ?? 'error'}`);
  }
  // The fake-SDK gateway runs only allowlisted tenants: never a real (test) account of this DB.
  try {
    writeFileSync(join(CONTROL_DIR, 'allow', tenant.tenantId), '');
  } catch {
    throw new StepError('setup', `cannot allowlist the tenant under ${CONTROL_DIR}/allow`);
  }
  return { tenant, email, host: tenant.domain };
}

/** The real login of `identifier`; its access token (`step` names the failure). */
async function logIn(step: Step, host: string, identifier: string, password: string) {
  const login = await expectStatus(
    step,
    call(host, 'POST', '/auth/login', { identifier, password }),
    200,
  );
  const token = login.accessToken;
  if (typeof token !== 'string')
    throw new StepError(step, `no access token (${String(login.status)})`);
  return token;
}

/** 2 login: the activation link sets the password, then the real login issues the access token. */
async function loginOwner(host: string, activationToken: string, email: string) {
  const password = newPassword();
  await expectStatus(
    'login',
    call(host, 'POST', '/auth/credential-token/consume', {
      token: activationToken,
      newPassword: password,
    }),
    204,
  );
  const token = await logIn('login', host, email, password);
  return { token, password };
}

/** 3 connect: the first branch's Zalo account. */
async function connectAccount(host: string, token: string) {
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
  return { branchId, accountId: String(account.id) };
}

/** 4 qr: the gateway forked the fake-SDK child, which put a QR in Redis for the api to show. */
async function waitQr(host: string, token: string, accountId: string) {
  await until('qr', async () => {
    const r = await expectStatus(
      'qr',
      call(host, 'GET', `/channel-accounts/${accountId}/qr`, undefined, token),
      200,
    );
    return r.qr ? true : `no QR yet (sessionState ${String(r.sessionState)})`;
  });
}

/** 5 connected: the fake phone scans; the status travels gateway -> core stream -> api. */
async function scanConnected(host: string, token: string, accountId: string) {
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
  return dir;
}

interface Staff {
  login: string;
  password: string;
  userId: string;
  name: string;
}

/** staff: one invited member through POST /users, activated with a random password. */
async function createStaff(
  host: string,
  token: string,
  assignment: { branchId: string; roleId: string },
  fullName: string,
  step: Step = 'staff',
): Promise<Staff> {
  const email = `smoke-staff-${uuidv7()}@example.vn`;
  const created = await expectStatus(
    step,
    call(host, 'POST', '/users', { fullName, email, assignments: [assignment] }, token),
    201,
  );
  const userId = (created.user as Item | undefined)?.id;
  const link = (created.activation as Item | undefined)?.link;
  const hash = typeof link === 'string' ? link.indexOf('#') : -1;
  if (typeof userId !== 'string' || typeof link !== 'string' || hash < 0)
    throw new StepError(step, 'no user id or activation link in the reply');
  const password = newPassword();
  await expectStatus(
    step,
    call(host, 'POST', '/auth/credential-token/consume', {
      token: link.slice(hash + 1),
      newPassword: password,
    }),
    204,
  );
  return { login: email, password, userId, name: fullName };
}

/** Register the synthetic Sale device once; it is never delivered to a push service. */
async function registerSyntheticDevice(host: string, saleA: Staff, step: Step) {
  const saleToken = await logIn(step, host, saleA.login, saleA.password);
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${uuidv7()}`;
  await expectStatus(
    step,
    call(
      host,
      'POST',
      '/push/subscriptions',
      {
        subscription: {
          endpoint,
          keys: {
            p256dh: keys.getPublicKey().toString('base64url'),
            auth: randomBytes(16).toString('base64url'),
          },
        },
      },
      saleToken,
    ),
    200,
  );
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 16);
}

/** e2e-setup-s3 after step 5: three staff members, Sale A's synthetic device, the handoff. */
async function setupS3(
  host: string,
  token: string,
  ctx: {
    tenantId: string;
    branchId: string;
    accountId: string;
    owner: { login: string; password: string };
  },
) {
  const roles = await expectStatus('staff', call(host, 'GET', '/roles', undefined, token), 200);
  const roleOf = (key: string) => {
    const id = items(roles).find((r) => r.systemKey === key)?.id;
    if (typeof id !== 'string') throw new StepError('staff', `no system role ${key}`);
    return id;
  };
  const sale = { branchId: ctx.branchId, roleId: roleOf('sale') };
  const manager = { branchId: ctx.branchId, roleId: roleOf('manager') };
  // Distinct first words: the spec's @mention query is the manager's first word.
  const suffix = randomBytes(3).toString('hex');
  const saleA = await createStaff(host, token, sale, `An Sale ${suffix}`);
  const saleB = await createStaff(host, token, sale, `Binh Sale ${suffix}`);
  const boss = await createStaff(host, token, manager, `Cuc Quanly ${suffix}`);
  say('s3-setup staff', `users ${saleA.userId}, ${saleB.userId}, ${boss.userId}`);

  // device: Sale A only (plan D5); the endpoint is synthetic and only its hash is handed on.
  const endpointHash = await registerSyntheticDevice(host, saleA, 'device');
  say('s3-setup device');
  writeHandoff('device', {
    tenantId: ctx.tenantId,
    host,
    accountId: ctx.accountId,
    owner: ctx.owner,
    saleA,
    saleB,
    manager: boss,
    endpointHash,
  });
}

/** e2e-setup-s4 after step 5: booking fixtures, an assigned inbound thread and browser handoff. */
async function setupS4(
  host: string,
  token: string,
  ctx: {
    tenantId: string;
    branchId: string;
    accountId: string;
    owner: { login: string; password: string };
  },
  emit = true,
) {
  const roles = await expectStatus('s4-setup', call(host, 'GET', '/roles', undefined, token), 200);
  const roleOf = (key: string) => {
    const id = items(roles).find((r) => r.systemKey === key)?.id;
    if (typeof id !== 'string') throw new StepError('s4-setup', `no system role ${key}`);
    return id;
  };
  const suffix = randomBytes(3).toString('hex');
  const manager = await createStaff(
    host,
    token,
    { branchId: ctx.branchId, roleId: roleOf('manager') },
    `Manager ${suffix}`,
    's4-setup',
  );
  const saleA = await createStaff(
    host,
    token,
    { branchId: ctx.branchId, roleId: roleOf('sale') },
    `Sale ${suffix}`,
    's4-setup',
  );
  const ktv = await createStaff(
    host,
    token,
    { branchId: ctx.branchId, roleId: roleOf('technician') },
    `KTV ${suffix}`,
    's4-setup',
  );
  const otherKtv = await createStaff(
    host,
    token,
    { branchId: ctx.branchId, roleId: roleOf('technician') },
    `Other KTV ${suffix}`,
    's4-setup',
  );

  // Configure the public booking page and a service/resource pair through the owner API.
  await expectStatus(
    's4-setup',
    call(
      host,
      'PATCH',
      '/tenant/booking',
      { publicEnabled: true, consentTextVersion: 's4-e2e-v1' },
      token,
    ),
    200,
  );
  const serviceName = `S4 service ${suffix}`;
  const service = await expectStatus(
    's4-setup',
    call(
      host,
      'POST',
      '/services',
      { name: serviceName, durationMinutes: 30, cleanupMinutes: 0, resourceKind: 'room' },
      token,
    ),
    201,
  );
  if (typeof service.id !== 'string') throw new StepError('s4-setup', 'no service id');
  await expectStatus(
    's4-setup',
    call(host, 'PUT', `/branches/${ctx.branchId}/services/${service.id}`, { enabled: true }, token),
    200,
  );
  await expectStatus(
    's4-setup',
    call(
      host,
      'POST',
      `/branches/${ctx.branchId}/resources`,
      { name: `S4 room ${suffix}`, kind: 'room' },
      token,
    ),
    201,
  );
  // The first branch already has the default frame (S16-02a): send the version it holds.
  const s4Settings = await expectStatus(
    's4-setup',
    call(host, 'GET', `/branches/${ctx.branchId}/booking-settings`, undefined, token),
    200,
  );
  await expectStatus(
    's4-setup',
    call(
      host,
      'PUT',
      `/branches/${ctx.branchId}/booking-settings`,
      {
        version: s4Settings.version,
        minLeadMinutes: 0,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        openingHours: Array.from({ length: 7 }, (_, index) => ({
          weekday: index + 1,
          opensAt: '08:00',
          closesAt: '20:00',
        })),
        closures: [],
      },
      token,
    ),
    200,
  );
  for (const performer of [ktv, otherKtv]) {
    await expectStatus(
      's4-setup',
      call(
        host,
        'PUT',
        `/branches/${ctx.branchId}/staff-skills/${performer.userId}`,
        { isDoctor: false, status: 'active', serviceIds: [service.id] },
        token,
      ),
      200,
    );
  }

  const endpointHash = await registerSyntheticDevice(host, saleA, 's4-setup');

  // Seed exactly one customer message using the fake SDK's atomic file handoff.
  const uid = `9${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
  const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
  const text = `e2e S4 inbound ${uuidv7()}`;
  const dir = join(CONTROL_DIR, ctx.accountId);
  const next = join(dir, `inbound-${msgId}.json.tmp`);
  writeFileSync(next, JSON.stringify({ msgId, uid, text }));
  renameSync(next, join(dir, `inbound-${msgId}.json`));
  const { conversationId } = await until('s4-setup', async () => {
    const list = await expectStatus(
      's4-setup',
      call(host, 'GET', '/conversations', undefined, token),
      200,
    );
    const conversation = items(list).find((item) => item.channelAccountId === ctx.accountId);
    if (!conversation) return 'no conversation yet';
    const page = await expectStatus(
      's4-setup',
      call(host, 'GET', `/conversations/${String(conversation.id)}/messages`, undefined, token),
      200,
    );
    return items(page).some((message) => message.direction === 'inbound' && message.text === text)
      ? { conversationId: String(conversation.id) }
      : 'conversation without the inbound message yet';
  });
  await expectStatus(
    's4-setup',
    call(
      host,
      'POST',
      `/conversations/${conversationId}/assignees`,
      { userId: saleA.userId, kind: 'sale' },
      token,
    ),
    201,
  );

  say('e2e setup S4', `manager ${manager.userId}, sale ${saleA.userId}, ktv ${ktv.userId}`);
  const handoff = {
    tenantId: ctx.tenantId,
    host,
    accountId: ctx.accountId,
    owner: ctx.owner,
    manager,
    saleA,
    ktv,
    otherKtv,
    serviceName,
    endpointHash,
  };
  if (emit) writeHandoff('s4-setup', handoff);
  return handoff;
}

/** e2e-setup-s5: schedule fixtures (roles, staff, shifts, appointments) for the S5 grid spec. */
async function setupS5(
  host: string,
  token: string,
  ctx: { tenantId: string; owner: { login: string; password: string } },
) {
  const S = 's5-setup';
  const branches = await expectStatus(S, call(host, 'GET', '/branches', undefined, token), 200);
  const branchId = items(branches)[0]?.id;
  if (typeof branchId !== 'string') throw new StepError(S, 'no branch');
  const roles = await expectStatus(S, call(host, 'GET', '/roles', undefined, token), 200);
  const techId = items(roles).find((r) => r.systemKey === 'technician')?.id;
  if (typeof techId !== 'string') throw new StepError(S, 'no system role technician');
  const sfx = randomBytes(3).toString('hex');
  const makeRole = async (name: string, grants: { permission: string; scope: string }[]) => {
    const created = await expectStatus(
      S,
      call(host, 'POST', '/roles', { name, grants }, token),
      201,
    );
    if (typeof created.id !== 'string') throw new StepError(S, 'no role id');
    return created.id;
  };
  const ownRoleId = await makeRole(`E2E chi minh ${sfx}`, [
    { permission: 'shift.view', scope: 'own' },
    { permission: 'appointment.view', scope: 'own' },
  ]);
  const viewRoleId = await makeRole(`E2E xem lich ${sfx}`, [
    { permission: 'shift.view', scope: 'branch' },
    { permission: 'appointment.view', scope: 'branch' },
  ]);
  const ktvA = await createStaff(host, token, { branchId, roleId: techId }, `KTV An ${sfx}`, S);
  const ktvB = await createStaff(host, token, { branchId, roleId: techId }, `KTV Binh ${sfx}`, S);
  const ktvC = await createStaff(host, token, { branchId, roleId: ownRoleId }, `KTV Chi ${sfx}`, S);
  const viewer = await createStaff(
    host,
    token,
    { branchId, roleId: viewRoleId },
    `Le tan ${sfx}`,
    S,
  );

  const service = await expectStatus(
    S,
    call(
      host,
      'POST',
      '/services',
      { name: `S5 dich vu ${sfx}`, durationMinutes: 30, cleanupMinutes: 0 },
      token,
    ),
    201,
  );
  const serviceId = service.id;
  if (typeof serviceId !== 'string') throw new StepError(S, 'no service id');
  await expectStatus(
    S,
    call(host, 'PUT', `/branches/${branchId}/services/${serviceId}`, { enabled: true }, token),
    200,
  );
  // The first branch already has the default frame (S16-02a): send the version it holds.
  const s5Settings = await expectStatus(
    S,
    call(host, 'GET', `/branches/${branchId}/booking-settings`, undefined, token),
    200,
  );
  await expectStatus(
    S,
    call(
      host,
      'PUT',
      `/branches/${branchId}/booking-settings`,
      {
        version: s5Settings.version,
        minLeadMinutes: 0,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        openingHours: Array.from({ length: 7 }, (_, index) => ({
          weekday: index + 1,
          opensAt: '08:00',
          closesAt: '20:00',
        })),
        closures: [],
      },
      token,
    ),
    200,
  );
  for (const p of [ktvA, ktvB, ktvC])
    await expectStatus(
      S,
      call(
        host,
        'PUT',
        `/branches/${branchId}/staff-skills/${p.userId}`,
        { isDoctor: false, status: 'active', serviceIds: [serviceId] },
        token,
      ),
      200,
    );

  const date = vietnamDatePlus(2);
  const makeTemplate = async (name: string, endsLocal: string) => {
    const t = await expectStatus(
      S,
      call(
        host,
        'POST',
        `/branches/${branchId}/shift-templates`,
        { name, segments: [{ startsLocal: '08:00', endsLocal }] },
        token,
      ),
      201,
    );
    if (typeof t.id !== 'string') throw new StepError(S, 'no template id');
    return t.id;
  };
  const dayTpl = await makeTemplate(`Ca ngay ${sfx}`, '17:00');
  const morningTpl = await makeTemplate(`Ca sang ${sfx}`, '12:00');
  for (const [p, templateId] of [
    [ktvA, dayTpl],
    [ktvB, morningTpl],
    [ktvC, dayTpl],
  ] as const)
    await expectStatus(
      S,
      call(
        host,
        'PUT',
        `/branches/${branchId}/shifts/${p.userId}/${date}`,
        { version: 0, templateIds: [templateId] },
        token,
      ),
      200,
    );

  const book = async (
    kind: string,
    time: string,
    performer: Staff,
    status: 'pending' | 'confirmed',
  ) => {
    const customerName = `Khach E2E ${kind} ${sfx}`;
    const customer = await expectStatus(
      S,
      call(host, 'POST', '/customers', { fullName: customerName }, token),
      201,
    );
    if (typeof customer.id !== 'string') throw new StepError(S, 'no customer id');
    const appt = await expectStatus(
      S,
      call(
        host,
        'POST',
        '/appointments',
        {
          customerId: customer.id,
          branchId,
          serviceId,
          startsAt: `${date}T${time}:00+07:00`,
          performerUserId: performer.userId,
          status,
        },
        token,
        { 'Idempotency-Key': uuidv7() },
      ),
      200,
    );
    if (typeof appt.id !== 'string') throw new StepError(S, 'no appointment id');
    return { id: appt.id, customerName };
  };
  const appts = {
    move: await book('move', '09:00', ktvA, 'confirmed'),
    refuse: await book('refuse', '13:00', ktvA, 'confirmed'),
    conflict: await book('conflict', '15:00', ktvA, 'confirmed'),
    own: await book('own', '10:00', ktvC, 'confirmed'),
  };

  say('e2e setup S5', `date ${date}, ktv ${ktvA.userId}, ${ktvB.userId}, ${ktvC.userId}`);
  writeHandoff(S, {
    tenantId: ctx.tenantId,
    host,
    date,
    owner: ctx.owner,
    ktvA,
    ktvB,
    ktvC,
    viewer,
    appts,
  });
}

/** The Vietnam calendar date (YYYY-MM-DD) `days` days after today. */
function vietnamDatePlus(days: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
    Date.now() + days * 86_400_000,
  );
}

/** e2e-setup-s5b: the S4 fixtures plus one shift template; use_shifts, shifts and leave stay for the spec. */
async function setupS5b(
  host: string,
  token: string,
  ctx: {
    tenantId: string;
    branchId: string;
    accountId: string;
    owner: { login: string; password: string };
  },
) {
  const S = 's5b-setup';
  let s4: Awaited<ReturnType<typeof setupS4>>;
  try {
    s4 = await setupS4(host, token, ctx, false);
  } catch (err) {
    if (err instanceof StepError && err.step === 's4-setup') throw new StepError(S, err.reason);
    throw err;
  }
  const date = vietnamDatePlus(1);
  const templateName = `Ca E2E ${randomBytes(3).toString('hex')}`;
  const t = await expectStatus(
    S,
    call(
      host,
      'POST',
      `/branches/${ctx.branchId}/shift-templates`,
      { name: templateName, segments: [{ startsLocal: '09:00', endsLocal: '11:00' }] },
      token,
    ),
    201,
  );
  if (typeof t.id !== 'string') throw new StepError(S, 'no template id');
  say('e2e setup S5b', `date ${date}, template ${t.id}`);
  writeHandoff(S, { ...s4, date, templateName, templateId: t.id });
}

/** e2e-setup-s6 after step 5: a campaign-eligible customer, branch manager and assigned sale. */
async function setupS6(
  host: string,
  token: string,
  ctx: {
    tenantId: string;
    branchId: string;
    accountId: string;
    owner: { login: string; password: string };
  },
  emit = true,
) {
  const S = 's6-setup';
  const roles = await expectStatus(S, call(host, 'GET', '/roles', undefined, token), 200);
  const roleOf = (key: string) => {
    const id = items(roles).find((r) => r.systemKey === key)?.id;
    if (typeof id !== 'string') throw new StepError(S, `no system role ${key}`);
    return id;
  };
  const suffix = randomBytes(3).toString('hex');
  const manager = await createStaff(
    host,
    token,
    { branchId: ctx.branchId, roleId: roleOf('manager') },
    `Manager ${suffix}`,
    S,
  );
  const saleA = await createStaff(
    host,
    token,
    { branchId: ctx.branchId, roleId: roleOf('sale') },
    `Sale ${suffix}`,
    S,
  );

  const customerUid = `9${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
  const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
  const text = `e2e S6 inbound ${uuidv7()}`;
  const dir = join(CONTROL_DIR, ctx.accountId);
  const next = join(dir, `inbound-${msgId}.json.tmp`);
  writeFileSync(next, JSON.stringify({ msgId, uid: customerUid, text }));
  renameSync(next, join(dir, `inbound-${msgId}.json`));
  const { conversationId, customerId } = await until(S, async () => {
    const list = await expectStatus(S, call(host, 'GET', '/conversations', undefined, token), 200);
    const conversation = items(list).find((item) => item.channelAccountId === ctx.accountId);
    if (!conversation) return 'no conversation yet';
    if (typeof conversation.id !== 'string' || typeof conversation.customerId !== 'string')
      return 'conversation without a customer yet';
    const page = await expectStatus(
      S,
      call(host, 'GET', `/conversations/${conversation.id}/messages`, undefined, token),
      200,
    );
    return items(page).some((message) => message.direction === 'inbound' && message.text === text)
      ? { conversationId: conversation.id, customerId: conversation.customerId }
      : 'conversation without the inbound message yet';
  });
  await expectStatus(
    S,
    call(
      host,
      'POST',
      `/conversations/${conversationId}/assignees`,
      { userId: saleA.userId, kind: 'sale' },
      token,
    ),
    201,
  );
  // Keep recent_contact clear: only the customer has sent a message during setup.
  await withTenant(ctx.tenantId, (tx) =>
    tx.execute(sql`
      UPDATE conversations
      SET status = 'done', status_at = now() - interval '2 days',
          last_inbound_at = now() - interval '2 days', updated_at = now()
      WHERE id = ${conversationId}
    `),
  );
  say(
    'e2e setup S6',
    `conversation ${conversationId}, manager ${manager.userId}, sale ${saleA.userId}`,
  );
  const handoff = {
    tenantId: ctx.tenantId,
    host,
    accountId: ctx.accountId,
    conversationId,
    customerId,
    customerUid,
    owner: ctx.owner,
    manager,
    saleA,
  };
  if (emit) writeHandoff(S, handoff);
  return handoff;
}

function s7Files() {
  const root = `${resolve(CONTROL_DIR)}/e2e/`;
  if (resolve(HANDOFF) !== HANDOFF || !HANDOFF.startsWith(root) || !HANDOFF.endsWith('-s7.json'))
    throw new StepError('s7-setup', 'invalid handoff path');
  const stem = HANDOFF.slice(0, -5);
  return {
    importPath: `${stem}-import.xlsx`,
    exportPath: `${stem}-export.xlsx`,
    requestPath: `${stem}-advance.req`,
    donePath: `${stem}-advance.done`,
  };
}

function readS7Handoff() {
  const paths = s7Files();
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const h = JSON.parse(readFileSync(HANDOFF, 'utf8')) as {
    tenantId: string;
    accountId: string;
    importedNames: string[];
    importPath: string;
    exportPath: string;
  };
  if (
    !uuid.test(h.tenantId) ||
    !uuid.test(h.accountId) ||
    h.importPath !== paths.importPath ||
    h.exportPath !== paths.exportPath ||
    !Array.isArray(h.importedNames) ||
    h.importedNames.length !== 2 ||
    h.importedNames.some(
      (name) => typeof name !== 'string' || !/^S7SWEEP-IMP-[A-Z0-9]+-[AB]$/.test(name),
    )
  )
    throw new StepError('s7-setup', 'invalid handoff');
  return h;
}

async function setupS7(host: string, token: string, ctx: Parameters<typeof setupS6>[2]) {
  const S = 's7-setup';
  const base = await setupS6(host, token, ctx, false);
  const serviceId = uuidv7(),
    appointmentId = uuidv7();
  // Keep random fixture names from resembling full phone numbers in the export leak checks.
  const suffix = randomBytes(6)
    .toString('hex')
    .toUpperCase()
    .replace(/(.{4})/g, '$1X');
  const serviceName = `E2E S7 service ${suffix}`;
  const starts = Date.now() - 2 * 3_600_000;
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
    new Date(starts),
  );
  const branch = await withTenant(ctx.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ name: string }>(
      sql`SELECT name FROM branches WHERE id = ${ctx.branchId}::uuid`,
    );
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${serviceId}, ${ctx.tenantId}, ${serviceName}, 60)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${ctx.tenantId}, ${ctx.branchId}, ${serviceId})`);
    const { rows: owners } = await tx.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM users WHERE email = ${ctx.owner.login}`,
    );
    const owner = owners[0]?.id;
    if (!owner || !rows[0]) throw new StepError(S, 'missing branch or owner');
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${ctx.tenantId}, ${ctx.branchId}, ${owner}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${appointmentId}, ${ctx.tenantId}, ${base.customerId}, ${ctx.branchId}, ${serviceId}, ${owner},
        ${new Date(starts).toISOString()}::timestamptz, ${new Date(starts + 3_600_000).toISOString()}::timestamptz,
        ${new Date(starts + 3_600_000).toISOString()}::timestamptz, 'in_progress', 'staff', ${owner})`);
    return rows[0].name;
  });
  const paths = s7Files();
  const importedNames = [`S7SWEEP-IMP-${suffix}-A`, `S7SWEEP-IMP-${suffix}-B`];
  const phoneSeed = randomBytes(3).readUIntBE(0, 3) % 1_000_000;
  const chunks: Buffer[] = [];
  for await (const chunk of writeXlsx({
    sheetName: 'Customers',
    headers: CUSTOMER_IMPORT_HEADERS,
    rows: importedNames.map((name, index) => [
      name,
      `0912${String((phoneSeed + index) % 1_000_000).padStart(6, '0')}`,
      index === 0 ? '1987-06-15' : '',
      '',
      '',
      branch,
    ]),
  }))
    chunks.push(Buffer.from(chunk as Uint8Array));
  writeFileSync(`${paths.importPath}.tmp`, Buffer.concat(chunks), { mode: 0o600 });
  renameSync(`${paths.importPath}.tmp`, paths.importPath);
  writeHandoff(S, {
    ...base,
    branchId: ctx.branchId,
    appointmentId,
    serviceName,
    date,
    importPath: paths.importPath,
    exportPath: paths.exportPath,
    importedNames,
  });
  say('e2e setup S7');
}

async function advanceS7() {
  const h = readS7Handoff(),
    paths = s7Files();
  const deadline = Date.now() + intEnv('E2E_STEP_TIMEOUT_S', '60', 1, 600) * 8_000;
  while (Date.now() < deadline) {
    if (existsSync(paths.requestPath)) {
      const request = JSON.parse(readFileSync(paths.requestPath, 'utf8')) as {
        campaignId?: unknown;
      };
      if (
        Object.keys(request).join(',') !== 'campaignId' ||
        typeof request.campaignId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.campaignId)
      )
        throw new StepError('s7-advance', 'invalid campaign id');
      const campaignId = request.campaignId;
      // due_at is immutable to spa_app. Translate this test clock with the tenant-scoped
      // schema-owner fixture, as the continuous campaign harness does.
      const updated = await asOwnerTenant(h.tenantId, (client) =>
        client.query<{ id: string }>(
          `UPDATE campaign_recipients r SET due_at = now() - interval '1 minute'
          FROM campaigns c WHERE c.id = $1::uuid AND c.channel_account_id = $2::uuid
            AND c.tenant_id = $3::uuid AND c.tenant_id = r.tenant_id
            AND r.campaign_id = c.id AND r.status = 'pending'
            AND r.enrollment_id IS NOT NULL RETURNING r.id::text AS id`,
          [campaignId, h.accountId, h.tenantId],
        ),
      );
      // Completion's outbox consumer may not have enrolled the customer yet. Keep polling.
      if (updated.rows.length > 0) {
        writeFileSync(`${paths.donePath}.tmp`, JSON.stringify({ campaignId }), { mode: 0o600 });
        renameSync(`${paths.donePath}.tmp`, paths.donePath);
        return;
      }
    }
    await new Promise<void>((done) => setTimeout(done, 100));
  }
  throw new StepError('s7-advance', 'timeout');
}

async function verifyS7() {
  const h = readS7Handoff();
  const workbook = await readXlsx(new Uint8Array(readFileSync(s7Files().exportPath)), {
    headers: CUSTOMER_EXPORT_HEADERS,
  });
  if (
    workbook.rows.length !== h.importedNames.length ||
    workbook.rows.some(
      (row) =>
        !/^0[35789]xx xxx \d{3}$/.test(row.cells[1]?.text ?? '') ||
        row.cells.some((cell) => /\d{9,}/.test(cell.text)),
    ) ||
    h.importedNames.some(
      (name) => workbook.rows.filter((row) => row.cells[0]?.text === name).length !== 1,
    )
  )
    throw new StepError('s7-verify', 'invalid export workbook');
}

async function setupS8(
  host: string,
  token: string,
  ctx: { tenantId: string; owner: { login: string; password: string } },
) {
  const data = await inventoryE2eFixture(
    { ...ctx, host },
    (method, path, body, status = 200) =>
      expectStatus('s8-setup', call(host, method, path, body, token), status),
    (assignment, name) => createStaff(host, token, assignment, name, 's8-setup'),
  );
  writeHandoff('s8-setup', data);
}

/** e2e-setup-s12: the S4 fixtures plus the customer-app tenant data (branch 2, portal on, customers, a second tenant). */
async function setupS12(
  host: string,
  token: string,
  ctx: {
    tenantId: string;
    branchId: string;
    accountId: string;
    owner: { login: string; password: string };
  },
) {
  const S = 's12-setup';
  let s4: Awaited<ReturnType<typeof setupS4>>;
  try {
    s4 = await setupS4(host, token, ctx, false);
  } catch (err) {
    if (err instanceof StepError && err.step === 's4-setup') throw new StepError(S, err.reason);
    throw err;
  }
  const other = await setupTenant();
  const otherLogin = await loginOwner(other.host, other.tenant.activation.token, other.email);
  const data = await s12E2eFixture(
    {
      tenantId: ctx.tenantId,
      host,
      accountId: ctx.accountId,
      branchId: ctx.branchId,
      controlDir: CONTROL_DIR,
      other: {
        tenantId: other.tenant.tenantId,
        host: other.host,
        owner: { login: other.email, password: otherLogin.password },
      },
    },
    (method, path, body, status = 200) =>
      expectStatus(S, call(host, method, path, body, token), status),
    (assignment, name) => createStaff(host, token, assignment, name, S),
    s4,
  );
  say('e2e setup S12', `branches ${data.branch1.id}, ${data.branch2.id}`);
  writeHandoff(S, data);
}

/** e2e-setup-s24: tenant B, a second Zalo account on the branch, then the S24 fixture data. */
async function setupS24(
  host: string,
  token: string,
  ctx: {
    tenantId: string;
    branchId: string;
    accountId: string;
    owner: { login: string; password: string };
  },
) {
  const S = 's24-setup';
  const other = await setupTenant({ customerApp: true });
  const otherLogin = await loginOwner(other.host, other.tenant.activation.token, other.email);
  const second = await connectAccount(host, token);
  // The fake SDK reports one self uid per control dir; a tenant needs a distinct one per active account.
  await waitQr(host, token, second.accountId);
  writeFileSync(join(CONTROL_DIR, second.accountId, 'self-uid'), '7100000000000000002');
  await scanConnected(host, token, second.accountId);
  const data = await s24E2eFixture(
    {
      tenantId: ctx.tenantId,
      host,
      branchId: ctx.branchId,
      accountA1: ctx.accountId,
      accountA2: second.accountId,
      controlDir: CONTROL_DIR,
      owner: ctx.owner,
      other: {
        tenantId: other.tenant.tenantId,
        host: other.host,
        owner: { login: other.email, password: otherLogin.password },
      },
    },
    {
      request: (method, path, body, status = 200) =>
        expectStatus(S, call(host, method, path, body, token), status),
      requestB: (method, path, body, status = 200) =>
        expectStatus(S, call(other.host, method, path, body, otherLogin.token), status),
      as: async (person, method, path, body) => {
        const personToken = await logIn(S, host, person.login, person.password);
        const r = await call(host, method, path, body, personToken);
        return { status: r.status, body: r.body };
      },
      staff: (assignment, name) => createStaff(host, token, assignment, name, S),
      until: (probe, ms) => until(S, probe, ms),
    },
  );
  say('e2e setup S24');
  writeHandoff(S, data);
}

/** 10 lookup: the core client asks the gateway for a synthetic number on the run's account. */
async function checkLookup(dir: string, account: { tenantId: string; channelAccountId: string }) {
  const phone = '+16502530000';
  const expected = { uid: 'smoke-lookup-uid', globalId: 'smoke-lookup-global' };
  const file = join(dir, 'lookups.json');
  writeFileSync(`${file}.tmp`, JSON.stringify({ [phone.slice(1)]: expected }));
  renameSync(`${file}.tmp`, file);
  const redis = new Redis({
    host: env('REDIS_HOST', 'redis'),
    port: Number(env('REDIS_PORT', '6379')),
    db: Number(env('REDIS_DB', '0')),
    ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
    lazyConnect: true,
  });
  redis.on('error', () => undefined);
  try {
    const { result } = await requestPhoneLookup(redis, { ...account, phone });
    if (result.status !== 'found')
      throw new StepError(
        'lookup',
        result.status === 'failed' ? `failed ${result.reason}` : result.status,
      );
    if (result.uid !== expected.uid || result.globalId !== expected.globalId)
      throw new StepError('lookup', 'unexpected identity');
  } finally {
    redis.disconnect();
    rmSync(file, { force: true });
  }
}

/** 11 account: portal registration through the real stack, the code read from the fake SDK's file. */
async function checkAccount(
  host: string,
  token: string,
  dir: string,
  account: { tenantId: string; channelAccountId: string },
) {
  const step = 'account';
  const national = '0900000457';
  const digits = '84900000457';
  const lookups = join(dir, 'lookups.json');
  const codes = join(dir, 'portal-codes.jsonl');
  try {
    const view = await expectStatus(
      step,
      call(host, 'GET', '/portal-settings', undefined, token),
      200,
    );
    const body = portalSettingsBodySchema.strip().parse(view.settings);
    await expectStatus(
      step,
      call(
        host,
        'PUT',
        '/portal-settings',
        {
          ...body,
          enabled: true,
          senderChannelAccountId: account.channelAccountId,
          termsVersion: 'smoke-terms-1',
        },
        token,
      ),
      200,
    );
    writeFileSync(
      `${lookups}.tmp`,
      JSON.stringify({ [digits]: { uid: 'smoke-account-uid', globalId: 'smoke-account-global' } }),
    );
    renameSync(`${lookups}.tmp`, lookups);

    await expectStatus(
      step,
      call(host, 'POST', '/portal/auth/start', { phone: national, purpose: 'register' }),
      202,
    );
    const { code } = await until<{ code: string }>(
      step,
      async () => {
        if (!existsSync(codes)) return 'no code sent';
        const last = readFileSync(codes, 'utf8').trim().split('\n').at(-1);
        if (!last) return 'no code sent';
        const text = String((JSON.parse(last) as { text?: unknown }).text ?? '');
        const at = text.normalize('NFC').indexOf(PORTAL_CODE_ANCHOR);
        const found = at < 0 ? null : /\b(\d{6})\b/.exec(text.normalize('NFC').slice(at));
        return found?.[1] ? { code: found[1] } : 'no code sent';
      },
      15_000,
    );

    const verifyBody = { phone: national, purpose: 'register', code };
    const verified = await expectStatus(
      step,
      call(host, 'POST', '/portal/auth/verify', verifyBody),
      200,
    );
    const ticket = String(verified.ticket ?? '');
    if (ticket.length !== 43) throw new StepError(step, 'unexpected ticket shape');
    const registerBody = {
      ticket,
      fullName: 'Smoke Customer',
      password: newPassword(),
      termsVersion: 'smoke-terms-1',
      acceptTerms: true,
    };
    const registered = await call(host, 'POST', '/portal/auth/register', registerBody);
    if (registered.status !== 204)
      throw new StepError(step, `register ${why(registered)} (expected 204)`);
    const session = registered.cookies
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.startsWith(`${PORTAL_SESSION_COOKIE}=`));
    if (!session) throw new StepError(step, 'no session cookie after register');
    const cookie = { cookie: session };

    const me = await expectStatus(
      step,
      call(host, 'GET', '/portal/me', undefined, undefined, cookie),
      200,
    );
    if (
      (me.account as { phoneMasked?: unknown } | undefined)?.phoneMasked !==
      maskPhone('+84900000457')
    )
      throw new StepError(step, 'unexpected masked phone');

    // Negatives: a code and a ticket are single use.
    const again = await call(host, 'POST', '/portal/auth/verify', verifyBody);
    if (
      again.status !== 400 ||
      (again.body as { code?: unknown } | null)?.code !== 'PORTAL_PROOF_INVALID'
    )
      throw new StepError(step, `verify replay ${why(again)} (expected 400 PORTAL_PROOF_INVALID)`);
    const reuse = await call(host, 'POST', '/portal/auth/register', registerBody);
    if (
      reuse.status !== 400 ||
      (reuse.body as { code?: unknown } | null)?.code !== 'PORTAL_PROOF_INVALID'
    )
      throw new StepError(
        step,
        `register replay ${why(reuse)} (expected 400 PORTAL_PROOF_INVALID)`,
      );

    // The echo of the code message is stored masked; the code is in no raw event and no message.
    await until(
      step,
      async () => {
        const rows = await withTenant(account.tenantId, (tx) =>
          tx.execute<{ payload: string }>(sql`
            SELECT payload::text AS payload FROM channel_events_raw
            WHERE channel_account_id = ${account.channelAccountId}
              AND payload::text LIKE ${`%${PORTAL_CODE_ANCHOR}%`}`),
        );
        if (rows.rows.length === 0) return 'echo not stored';
        if (!rows.rows.every((r) => r.payload.includes(PORTAL_CODE_MASK)))
          throw new StepError(step, 'echo stored without the mask');
        return true;
      },
      15_000,
    );
    const leaks = await withTenant(account.tenantId, (tx) =>
      tx.execute<{ n: number }>(sql`
        SELECT (SELECT count(*) FROM channel_events_raw WHERE payload::text LIKE ${`%${code}%`})::int
          + (SELECT count(*) FROM messages m WHERE m::text LIKE ${`%${code}%`})::int AS n`),
    );
    if ((leaks.rows[0]?.n ?? 1) !== 0)
      throw new StepError(step, 'code stored in raw events or messages');

    await expectStatus(
      step,
      call(host, 'POST', '/portal/auth/logout', undefined, undefined, cookie),
      204,
    );
    const gone = await call(host, 'GET', '/portal/me', undefined, undefined, cookie);
    if (
      gone.status !== 401 ||
      (gone.body as { code?: unknown } | null)?.code !== 'PORTAL_SESSION_INVALID'
    )
      throw new StepError(
        step,
        `me after logout ${why(gone)} (expected 401 PORTAL_SESSION_INVALID)`,
      );
  } finally {
    rmSync(lookups, { force: true });
    rmSync(`${lookups}.tmp`, { force: true });
    rmSync(codes, { force: true });
  }
}

/** e2e-verify-s24: K5b, cross-tenant staff calls, the leak scan and the cleanup. */
async function verifyS24() {
  const h = parseS24Handoff(JSON.parse(readFileSync(HANDOFF, 'utf8')));
  try {
    await runS24Verify(h, {
      call,
      codeOfUid: async (tenantId, uid) => {
        const r = await withTenant(tenantId, (tx) =>
          tx.execute<{ lookupAt: string | null; sender: string; purpose: string }>(sql`
            SELECT lookup_at::text AS "lookupAt", sender_channel_account_id::text AS sender, purpose
            FROM customer_verification_codes WHERE lookup_uid = ${uid}
            ORDER BY created_at DESC, id DESC LIMIT 1`),
        );
        return r.rows[0];
      },
      leakCount: async (tenantId, codes) => {
        let total = 0;
        for (const code of codes) {
          const p = leakPattern(code);
          const r = await withTenant(tenantId, (tx) =>
            tx.execute<{ n: number }>(sql`
              SELECT (SELECT count(*) FROM channel_events_raw WHERE payload::text ~ ${p})::int
                + (SELECT count(*) FROM messages m WHERE m::text ~ ${p})::int
                + (SELECT count(*) FROM audit_logs a WHERE a::text ~ ${p})::int AS n`),
          );
          total += r.rows[0]?.n ?? 0;
        }
        return total;
      },
      maskedEchoes: async (tenantId) => {
        const r = await withTenant(tenantId, (tx) =>
          tx.execute<{ anchored: number; unmasked: number }>(sql`
            SELECT count(*)::int AS anchored,
              (count(*) FILTER (WHERE payload::text NOT LIKE ${`%${PORTAL_CODE_MASK}%`}))::int AS unmasked
            FROM channel_events_raw WHERE payload::text LIKE ${`%${PORTAL_CODE_ANCHOR}%`}`),
        );
        return r.rows[0] ?? { anchored: 0, unmasked: 0 };
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      until: (probe, ms) => until('s24-verify', probe, ms),
      say,
      controlDir: CONTROL_DIR,
    });
  } catch (e) {
    throw new StepError('s24-verify', e instanceof Error ? e.message : 'error');
  }
}

/** Resolves `true` after all the smoke steps, `false` after an e2e setup alone. */
/** e2e-run-s24: the S24 API scenarios against the stack the setup built (SDK is the fake one). */
async function runS24() {
  const h = parseS24Handoff(JSON.parse(readFileSync(HANDOFF, 'utf8')));
  try {
    await runS24Scenarios(h, {
      call,
      codeRows: async (tenantId) => {
        const r = await withTenant(tenantId, (tx) =>
          tx.execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM customer_verification_codes`,
          ),
        );
        return r.rows[0]?.n ?? 0;
      },
      codeOfUid: async (tenantId, uid) => {
        const r = await withTenant(tenantId, (tx) =>
          tx.execute<{ lookupAt: string | null; sender: string; purpose: string }>(sql`
            SELECT lookup_at::text AS "lookupAt", sender_channel_account_id::text AS sender, purpose
            FROM customer_verification_codes WHERE lookup_uid = ${uid}
            ORDER BY created_at DESC, id DESC LIMIT 1`),
        );
        return r.rows[0];
      },
      lookup: async (tenantId, channelAccountId, phone) => {
        const redis = new Redis({
          host: env('REDIS_HOST', 'redis'),
          port: Number(env('REDIS_PORT', '6379')),
          db: Number(env('REDIS_DB', '0')),
          ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
          lazyConnect: true,
        });
        redis.on('error', () => undefined);
        try {
          return (await requestPhoneLookup(redis, { tenantId, channelAccountId, phone })).result;
        } finally {
          redis.disconnect();
        }
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      until: (probe, ms) => until('s24-run', probe, ms),
      say,
      password: newPassword,
      controlDir: CONTROL_DIR,
    });
  } catch (e) {
    throw new StepError('s24-run', e instanceof Error ? e.message : 'error');
  }
}

/** e2e-setup-s25: two fresh tenants (inventory plan), each with its owner, a branch, a warehouse and a customer. */
async function setupS25() {
  const S = 's25-setup';
  const make = async () => {
    const t = await setupTenant({ inventory: true });
    const { token, password } = await loginOwner(t.host, t.tenant.activation.token, t.email);
    const branches = await expectStatus(S, call(t.host, 'GET', '/branches', undefined, token), 200);
    const branchId = items(branches)[0]?.id;
    if (typeof branchId !== 'string') throw new StepError(S, 'no branch');
    const warehouse = await expectStatus(
      S,
      call(
        t.host,
        'POST',
        '/inventory/warehouses',
        { name: `Kho ${uuidv7().slice(-8)}`, branchId },
        token,
      ),
      201,
    );
    const customer = await expectStatus(
      S,
      call(t.host, 'POST', '/customers', { fullName: 'Khach S25' }, token),
      201,
    );
    return {
      host: t.host,
      tenantId: t.tenant.tenantId,
      owner: { login: t.email, password },
      branchId,
      warehouseId: String(warehouse.id),
      customerId: String(customer.id),
    };
  };
  const a = await make();
  const b = await make();
  say('e2e setup S25');
  writeHandoff(S, { a, b });
}

/** e2e-run-s25: the S25 retail scenarios against the stack the setup built; removes the handoff. */
async function runS25() {
  try {
    const h = parseS25Handoff(JSON.parse(readFileSync(HANDOFF, 'utf8')));
    await runS25Scenarios(h, { call, say });
  } catch (e) {
    throw new StepError('s25-run', e instanceof Error ? e.message : 'error');
  } finally {
    rmSync(HANDOFF, { force: true });
  }
}

async function run(): Promise<boolean> {
  readSettings();
  if (MODE === 'e2e-advance-s7') {
    await advanceS7();
    return false;
  }
  if (MODE === 'e2e-verify-s7') {
    await verifyS7();
    return false;
  }
  if (MODE === 'e2e-run-s24') {
    await runS24();
    return false;
  }
  if (MODE === 'e2e-verify-s24') {
    await verifyS24();
    return false;
  }
  if (MODE === 'e2e-setup-s25') {
    await setupS25();
    return false;
  }
  if (MODE === 'e2e-run-s25') {
    await runS25();
    return false;
  }
  const { tenant, email, host } = await setupTenant({
    campaign: MODE === 'e2e-setup-s6' || MODE === 'e2e-setup-s7',
    inventory: MODE === 'e2e-setup-s8',
    customerApp:
      MODE === '' ||
      MODE === 'e2e-setup-s8' ||
      MODE === 'e2e-setup-s12' ||
      MODE === 'e2e-setup-s24',
  });
  if (MODE === 'e2e-setup') {
    writeHandoff('setup', {
      tenantId: tenant.tenantId,
      host,
      email,
      activationToken: tenant.activation.token,
    });
    say('setup', `tenant ${tenant.tenantId}, host ${host}`);
    return false; // steps 2-8 run in the browser (scripts/e2e-zalo/zalo-connect-reply.spec.mjs)
  }
  say('setup', `tenant ${tenant.tenantId}, host ${host}`);

  const { token, password } = await loginOwner(host, tenant.activation.token, email);
  say('login');
  if (MODE === 'e2e-setup-s8') {
    await setupS8(host, token, { tenantId: tenant.tenantId, owner: { login: email, password } });
    return false;
  }
  if (MODE === 'e2e-setup-s5') {
    await setupS5(host, token, {
      tenantId: tenant.tenantId,
      owner: { login: email, password },
    });
    return false; // the steps s5-* run in the browser (scripts/e2e-zalo/s5-schedule-flow.spec.mjs)
  }
  const { branchId, accountId } = await connectAccount(host, token);
  say('connect', `channel account ${accountId}`);

  let keep = false; // e2e-setup-s3 hands a connected account to the spec, which removes it
  try {
    await waitQr(host, token, accountId);
    say('qr');
    const dir = await scanConnected(host, token, accountId);
    say('connected');

    if (MODE === 'e2e-setup-s24') {
      await setupS24(host, token, {
        tenantId: tenant.tenantId,
        branchId,
        accountId,
        owner: { login: email, password },
      });
      keep = true;
      return false;
    }

    if (MODE === 'e2e-setup-s12') {
      await setupS12(host, token, {
        tenantId: tenant.tenantId,
        branchId,
        accountId,
        owner: { login: email, password },
      });
      keep = true;
      return false;
    }

    if (MODE === 'e2e-setup-s3') {
      await setupS3(host, token, {
        tenantId: tenant.tenantId,
        branchId,
        accountId,
        owner: { login: email, password },
      });
      keep = true;
      return false; // the steps s3-* run in the browser (scripts/e2e-zalo/s3-inbox-flow.spec.mjs)
    }

    if (MODE === 'e2e-setup-s5b') {
      await setupS5b(host, token, {
        tenantId: tenant.tenantId,
        branchId,
        accountId,
        owner: { login: email, password },
      });
      keep = true;
      return false; // the steps s5b-* run in the browser (S5-16f)
    }

    if (MODE === 'e2e-setup-s6') {
      await setupS6(host, token, {
        tenantId: tenant.tenantId,
        branchId,
        accountId,
        owner: { login: email, password },
      });
      keep = true;
      return false; // the S6 campaign spec removes the connected account (S6-15g)
    }

    if (MODE === 'e2e-setup-s7') {
      await setupS7(host, token, {
        tenantId: tenant.tenantId,
        branchId,
        accountId,
        owner: { login: email, password },
      });
      keep = true;
      return false;
    }

    if (MODE === 'e2e-setup-s4') {
      await setupS4(host, token, {
        tenantId: tenant.tenantId,
        branchId,
        accountId,
        owner: { login: email, password },
      });
      keep = true;
      return false; // the setup guard consumes the handoff; S4-16g adds the browser flow
    }

    // 6 inbound: one customer message (synthetic uid and text).
    const uid = `9${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
    const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
    const text = `smoke inbound ${uuidv7()}`;
    // S15-09e: the fake getUserInfo answers this uid with a synthetic phone (written before the
    // message, renamed into place like it). Only the default smoke writes it: step 9 needs it.
    const profilesNext = join(dir, 'profiles.json.tmp');
    writeFileSync(profilesNext, JSON.stringify({ [uid]: { phoneNumber: '84900000123' } }));
    renameSync(profilesNext, join(dir, 'profiles.json'));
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

    // 9 profile: the uid's (effective) customer holds a phone identity. Counts only, no phone.
    if (existsSync(join(dir, 'profiles.json'))) {
      await until(
        'profile',
        async () => {
          const found = await withTenant(tenant.tenantId, (tx) =>
            tx.execute<{ phones: number }>(sql`
              SELECT count(p.id)::int AS phones FROM customer_identities u
              JOIN customers cu ON cu.tenant_id = u.tenant_id AND cu.id = u.customer_id
              JOIN customers cp ON COALESCE(cp.merged_into_id, cp.id) = COALESCE(cu.merged_into_id, cu.id)
              JOIN customer_identities p ON p.tenant_id = cp.tenant_id AND p.customer_id = cp.id
                AND p.kind = 'phone'
              WHERE u.kind = 'zalo_uid' AND u.channel_account_id = ${accountId} AND u.value = ${uid}`),
          );
          return (found.rows[0]?.phones ?? 0) > 0
            ? true
            : 'no phone identity on the uid customer yet';
        },
        Math.max(10_000, TIMEOUT_MS),
      );
      say('profile');
    }

    // 10 lookup.
    await checkLookup(dir, { tenantId: tenant.tenantId, channelAccountId: accountId });
    say('lookup');

    // 11 account (customer portal registration), only with the portal plan of the default mode.
    if (MODE === '') {
      await checkAccount(host, token, dir, {
        tenantId: tenant.tenantId,
        channelAccountId: accountId,
      });
      say('account');
    }
  } finally {
    // Best effort: a removed account is no longer run by the gateway on the next smoke.
    if (!keep)
      await call(host, 'DELETE', `/channel-accounts/${accountId}`, undefined, token).catch(
        () => null,
      );
  }
  return true;
}

try {
  // An e2e setup is only the first step: scripts/smoke-zalo.sh --e2e reports the whole run.
  if (await run()) process.stdout.write('smoke-zalo: PASSED\n');
  process.exitCode = 0;
} catch (err) {
  const setupExitCode = setupFailureExitCode(MODE);
  if (
    setupExitCode === S24_SETUP_EXIT ||
    setupExitCode === S24_RUN_EXIT ||
    setupExitCode === S24_VERIFY_EXIT
  ) {
    process.stderr.write(
      `smoke-zalo: FAILED at ${setupExitCode === S24_VERIFY_EXIT ? 's24-verify' : setupExitCode === S24_RUN_EXIT ? 's24-run' : 's24-setup'}: ${err instanceof StepError ? err.reason : 'driver error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (setupExitCode === S25_SETUP_EXIT || setupExitCode === S25_RUN_EXIT) {
    process.stderr.write(
      `smoke-zalo: FAILED at ${setupExitCode === S25_RUN_EXIT ? 's25-run' : 's25-setup'}: ${err instanceof StepError ? err.reason : 'driver error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (setupExitCode === S12_SETUP_EXIT) {
    process.stderr.write(
      `smoke-zalo: FAILED at s12-setup: ${err instanceof StepError ? err.reason : 'driver error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (setupExitCode === S8_SETUP_EXIT) {
    process.stderr.write('smoke-zalo: FAILED at s8-setup: driver error\n');
    process.exitCode = setupExitCode;
  } else if (
    setupExitCode === S7_SETUP_EXIT ||
    setupExitCode === S7_ADVANCE_EXIT ||
    setupExitCode === S7_VERIFY_EXIT
  ) {
    const step =
      setupExitCode === S7_SETUP_EXIT
        ? 's7-setup'
        : setupExitCode === S7_ADVANCE_EXIT
          ? 's7-advance'
          : 's7-verify';
    process.stderr.write(
      `smoke-zalo: FAILED at ${step}: ${err instanceof StepError ? err.reason : 'driver error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (setupExitCode === S6_SETUP_EXIT) {
    process.stderr.write(
      err instanceof StepError
        ? `smoke-zalo: FAILED at s6-setup ${err.step}: ${err.reason}\n`
        : `smoke-zalo: FAILED at s6-setup: ${err instanceof Error ? err.name : 'error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (setupExitCode === S5B_SETUP_EXIT) {
    process.stderr.write(
      err instanceof StepError
        ? `smoke-zalo: FAILED at s5b-setup ${err.step}: ${err.reason}\n`
        : `smoke-zalo: FAILED at s5b-setup: ${err instanceof Error ? err.name : 'error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (setupExitCode === S5_SETUP_EXIT) {
    process.stderr.write(
      err instanceof StepError
        ? `smoke-zalo: FAILED at s5-setup ${err.step}: ${err.reason}\n`
        : `smoke-zalo: FAILED at s5-setup: ${err instanceof Error ? err.name : 'error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (err instanceof StepError && setupExitCode === S4_SETUP_EXIT) {
    process.stderr.write(`smoke-zalo: FAILED at s4-setup ${err.step}: ${err.reason}\n`);
    process.exitCode = setupExitCode;
  } else if (setupExitCode === S4_SETUP_EXIT) {
    process.stderr.write(
      `smoke-zalo: FAILED at s4-setup: ${err instanceof Error ? err.name : 'error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else if (err instanceof StepError && setupExitCode === S3_SETUP_EXIT) {
    process.stderr.write(`smoke-zalo: FAILED at s3-setup ${err.step}: ${err.reason}\n`);
    process.exitCode = setupExitCode;
  } else if (err instanceof StepError) {
    process.stderr.write(`smoke-zalo: FAILED at ${err.step}: ${err.reason}\n`);
    process.exitCode = err.step in SMOKE_EXIT ? SMOKE_EXIT[err.step as keyof typeof SMOKE_EXIT] : 1;
  } else if (setupExitCode === S3_SETUP_EXIT) {
    process.stderr.write(
      `smoke-zalo: FAILED at s3-setup: ${err instanceof Error ? err.name : 'error'}\n`,
    );
    process.exitCode = setupExitCode;
  } else {
    process.stderr.write(`smoke-zalo: FAILED: ${err instanceof Error ? err.name : 'error'}\n`);
    process.exitCode = 1;
  }
} finally {
  await closeDatabase().catch(() => undefined);
}
