// DEV ONLY (S10-26a): the setup driver of `make e2e-khach` (scripts/e2e-khach.sh). Runs in the Compose
// `tools` service against the RUNNING stack of this project through Caddy. It makes TWO fresh tenants
// A and B (real provision_tenant with a plan holding `customer_app`, then the real HTTP API as each
// owner): a service, its branch link, a published branch + service and the portal switched on; A also
// gets one service that is NOT published. S10-26b adds three tenants set up exactly like A and B, seen
// open (`home` 200), then closed: `off` (the owner switches the app off), `noplan` (the platform moves
// it to a plan without `customer_app`) and `suspended` (the platform suspends it), both through
// PlatformTenantsService as the console does. The handoff (PORTAL_HANDOFF, absolute file under
// /zalodata/e2e-khach/, mode 0600, written then renamed) holds ids, host and display names only:
// never a password, token or email. Printed on failure: the step and an HTTP status/problem code.
// Exit codes: 0 ok, 10 any failure.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, isAbsolute, resolve } from 'node:path';
import { PLAN_FEATURE_CUSTOMER_APP } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { PlatformTenantsService } from '../../src/modules/platform/tenants/tenants.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import { BrandingStorage } from '../../src/platform/storage/branding-storage.js';
import { putUploadObject, realImage } from '../support/branding-fixture.js';
import {
  createProvisionedTenant,
  createTestPlan,
  createTestPlatformAdmin,
  testProvisionService,
} from '../support/provisioned-tenant-fixture.js';

class StepError extends Error {
  constructor(
    readonly step: string,
    readonly reason: string,
  ) {
    super(`${step}: ${reason}`);
  }
}

const env = (name: string, fallback: string) => process.env[name]?.trim() || fallback;
const API_HOST = env('SMOKE_API_HOST', 'caddy');
const API_PORT = Number(env('SMOKE_API_PORT', '80'));
const ROOT_DOMAIN = env('TENANT_ROOT_DOMAIN', 'spa.localhost');
const HANDOFF = env('PORTAL_HANDOFF', '');
const STEP = process.env.PORTAL_STEP ?? 'setup';
const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const storage = new BrandingStorage(config);

interface Reply {
  status: number;
  body: unknown;
}

function call(
  host: string,
  method: 'GET' | 'POST' | 'PUT',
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
  return new Promise((resolveReply, reject) => {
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
          resolveReply({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', reject);
    req.end(payload);
  });
}

type Obj = Record<string, unknown>;

/** The reply body when the status matches; else a StepError naming the status and problem code only. */
async function expectStatus(step: string, reply: Promise<Reply>, status: number): Promise<Obj> {
  let r: Reply;
  try {
    r = await reply;
  } catch (err) {
    throw new StepError(step, err instanceof Error ? err.message : 'HTTP_ERROR');
  }
  if (r.status !== status) {
    const code = (r.body as { code?: unknown } | null)?.code;
    throw new StepError(
      step,
      `HTTP ${r.status}${typeof code === 'string' ? ` ${code}` : ''} (expected ${status})`,
    );
  }
  return (r.body ?? {}) as Obj;
}

const versionOf = (list: unknown, key: string, id: string) => {
  const row = (Array.isArray(list) ? (list as Obj[]) : []).find((x) => x[key] === id);
  return typeof row?.version === 'number' ? row.version : 0;
};

async function setupTenant(label: string, planId: string, withHidden: boolean) {
  const sfx = randomBytes(4).toString('hex');
  const spaName = `Spa ${label.toUpperCase()}${sfx}`;
  const serviceName = `Dich vu ${label.toUpperCase()}${sfx}`;
  const email = `portal-${uuidv7()}@example.vn`;
  const tenant = await createProvisionedTenant({
    name: spaName,
    ownerEmail: email,
    rootDomain: ROOT_DOMAIN,
    planId,
  }).catch((err: { code?: string }) => {
    throw new StepError(`${label}-provision`, err.code ?? 'error');
  });
  const host = tenant.domain;
  const step = `${label}-setup`;
  const password = `Portal-${randomBytes(12).toString('base64url')}!`;
  await expectStatus(
    `${label}-activate`,
    call(host, 'POST', '/auth/credential-token/consume', {
      token: tenant.activation.token,
      newPassword: password,
    }),
    204,
  );
  const login = await expectStatus(
    `${label}-login`,
    call(host, 'POST', '/auth/login', { identifier: email, password }),
    200,
  );
  const token = login.accessToken;
  if (typeof token !== 'string') throw new StepError(`${label}-login`, 'no access token');

  const branches = await expectStatus(step, call(host, 'GET', '/branches', undefined, token), 200);
  const branchId = (branches.items as Obj[] | undefined)?.[0]?.id;
  if (typeof branchId !== 'string') throw new StepError(step, 'no branch');

  const newService = async (name: string) => {
    const s = await expectStatus(
      step,
      call(host, 'POST', '/services', { name, durationMinutes: 30, cleanupMinutes: 0 }, token),
      201,
    );
    if (typeof s.id !== 'string') throw new StepError(step, 'no service id');
    await expectStatus(
      step,
      call(host, 'PUT', `/branches/${branchId}/services/${s.id}`, { enabled: true }, token),
      200,
    );
    return s.id;
  };
  const serviceId = await newService(serviceName);
  const hiddenServiceId = withHidden
    ? await newService(`Dich vu an ${label.toUpperCase()}${sfx}`)
    : null;

  // Publish through the owner's portal settings API (each reply is the fresh view with the new versions).
  const view = await expectStatus(
    step,
    call(host, 'GET', '/portal-settings', undefined, token),
    200,
  );
  const settings = view.settings as Obj;
  let published = await expectStatus(
    step,
    call(
      host,
      'PUT',
      `/portal-settings/branches/${branchId}`,
      {
        version: versionOf(view.branches, 'branchId', branchId),
        published: true,
        publicPhone: null,
        zaloUrl: null,
        sortOrder: 0,
      },
      token,
    ),
    200,
  );
  published = await expectStatus(
    step,
    call(
      host,
      'PUT',
      `/portal-settings/services/${serviceId}`,
      {
        version: versionOf(published.services, 'serviceId', serviceId),
        published: true,
        sortOrder: 0,
      },
      token,
    ),
    200,
  );
  const current = published.settings as Obj;
  const portalBody = (version: unknown, enabled: boolean) => ({
    version,
    enabled,
    displayName: spaName,
    intro: null,
    primaryColor: settings.primaryColor,
    showPrices: settings.showPrices,
    senderChannelAccountId: null,
    visitReminderText: null,
    consentTextVersion: null,
    termsVersion: null,
    clinicalDefaultPhotosVisible: settings.clinicalDefaultPhotosVisible,
    clinicalDefaultNotesVisible: settings.clinicalDefaultNotesVisible,
  });
  const opened = await expectStatus(
    step,
    call(
      host,
      'PUT',
      '/portal-settings',
      portalBody(current.version ?? settings.version, true),
      token,
    ),
    200,
  );
  await expectStatus(`${label}-home`, call(host, 'GET', '/portal/public/home'), 200);
  /** The owner switches the app off through the same settings API (the token never leaves here). */
  const switchOff = async () => {
    await expectStatus(
      `${label}-close`,
      call(
        host,
        'PUT',
        '/portal-settings',
        portalBody((opened.settings as Obj | undefined)?.version, false),
        token,
      ),
      200,
    );
  };
  return {
    host,
    email,
    password,
    tenantId: tenant.tenantId,
    token,
    view: {
      tenantId: tenant.tenantId,
      host,
      spaName,
      branchId,
      serviceId,
      serviceName,
      hiddenServiceId,
    },
    switchOff,
  };
}

function writeHandoff(data: object, file = HANDOFF, tmpFlag: 'wx' | 'w' = 'wx') {
  const inside = '/zalodata/e2e-khach/';
  if (!isAbsolute(file) || resolve(file) !== file || !file.startsWith(inside))
    throw new StepError('handoff', `PORTAL_HANDOFF must be a file under ${inside}`);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600, flag: tmpFlag });
    renameSync(`${file}.tmp`, file);
  } catch {
    throw new StepError('handoff', 'cannot write the handoff file');
  }
}

const sortedKeys = async (tenantId: string) =>
  (await storage.listBranding(tenantId)).map((e) => e.key).sort();

/** Puts a fresh logo image in storage and attaches it as the tenant's logo through the HTTP API. */
async function attachLogo(
  label: string,
  host: string,
  tenantId: string,
  token: string,
  rgb: [number, number, number],
) {
  const key = await putUploadObject(config, storage, tenantId, await realImage(600, 600, rgb));
  await expectStatus(`${label}-logo`, call(host, 'POST', '/tenant/logo', { key }, token), 200);
}

async function logoChange() {
  let owner: {
    host: string;
    email: string;
    password: string;
    tenantId: string;
    before: { a: string[]; b: string[]; bTenantId: string };
  };
  try {
    owner = JSON.parse(readFileSync(`${HANDOFF}.owner`, 'utf8'));
  } catch {
    throw new StepError('logo-handoff', 'unreadable owner handoff');
  }
  const login = await expectStatus(
    'a-login',
    call(owner.host, 'POST', '/auth/login', { identifier: owner.email, password: owner.password }),
    200,
  );
  const token = login.accessToken;
  if (typeof token !== 'string') throw new StepError('a-login', 'no access token');
  await attachLogo('a', owner.host, owner.tenantId, token, [200, 40, 40]);
  let now: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    now = await sortedKeys(owner.tenantId);
    if (now.length === 6) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (now.length !== 6) throw new StepError('logo-change', `A has ${now.length} branding objects`);
  if (now.some((k) => owner.before.a.includes(k)))
    throw new StepError('logo-change', 'an old A object remains');
  const bNow = await sortedKeys(owner.before.bTenantId);
  if (JSON.stringify(bNow) !== JSON.stringify(owner.before.b))
    throw new StepError('logo-change', 'B objects changed');
  process.stdout.write('e2e-khach: ok logo-change\n');
}

try {
  if (STEP === 'logo') {
    await logoChange();
  } else {
    const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
    const aSetup = await setupTenant('a', planId, true);
    const a = aSetup.view;
    const bFull = await setupTenant('b', planId, false);
    const b = bFull.view;
    const aFull = aSetup;

    await attachLogo('a', aFull.host, aFull.tenantId, aFull.token, [31, 104, 188]);
    await attachLogo('b', bFull.host, bFull.tenantId, bFull.token, [20, 160, 80]);
    const before = { a: await sortedKeys(a.tenantId), b: await sortedKeys(b.tenantId) };
    for (const [id, list] of [
      [a.tenantId, before.a],
      [b.tenantId, before.b],
    ] as const) {
      if (list.length !== 6 || !list.every((k) => k.startsWith(`tenants/${id}/branding/`)))
        throw new StepError('logo-setup', 'expected 6 branding objects');
    }
    writeHandoff(
      {
        host: aFull.host,
        email: aFull.email,
        password: aFull.password,
        tenantId: aFull.tenantId,
        before: { ...before, bTenantId: b.tenantId },
      },
      `${HANDOFF}.owner`,
    );

    // Three more tenants, each open first (setupTenant checked `home` 200), then closed one way each.
    const off = await setupTenant('off', planId, false);
    const noplan = await setupTenant('noplan', planId, false);
    const suspended = await setupTenant('suspended', planId, false);
    const { config, service: provisioning } = testProvisionService({
      TENANT_ROOT_DOMAIN: ROOT_DOMAIN,
    });
    const platform = new PlatformTenantsService(provisioning, {
      ...config,
      tenantRootDomain: ROOT_DOMAIN,
    });
    const admin = { adminId: await createTestPlatformAdmin(), ip: null, requestId: uuidv7() };
    await off.switchOff();
    const barePlanId = await createTestPlan(3, 10, { features: [] });
    await platform
      .changeSubscription(noplan.view.tenantId, { planId: barePlanId }, admin)
      .catch((err: { code?: string }) => {
        throw new StepError('noplan-close', err.code ?? 'error');
      });
    await platform
      .suspend(suspended.view.tenantId, { ...admin, requestId: uuidv7() })
      .catch((err: { code?: string }) => {
        throw new StepError('suspended-close', err.code ?? 'error');
      });
    const closedView = ({ view: t }: { view: typeof a }) => ({
      host: t.host,
      spaName: t.spaName,
      serviceName: t.serviceName,
      serviceId: t.serviceId,
      branchId: t.branchId,
    });
    writeHandoff({
      a,
      b,
      closed: {
        off: closedView(off),
        noplan: closedView(noplan),
        suspended: closedView(suspended),
      },
    });
    process.stdout.write('e2e-khach: ok setup (two open tenants, three closed)\n');
  }
} catch (err) {
  process.stderr.write(
    err instanceof StepError
      ? `e2e-khach: driver FAILED at ${err.step}: ${err.reason}\n`
      : `e2e-khach: driver FAILED: ${err instanceof Error ? err.name : 'error'}\n`,
  );
  process.exitCode = 10;
} finally {
  await closeDatabase().catch(() => undefined);
}
