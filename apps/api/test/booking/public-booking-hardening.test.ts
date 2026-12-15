import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createLogger } from '@spamkt/logger';
import {
  publicBookingRequestResponseSchema,
  publicBookingViewSchema,
  publicHoldResponseSchema,
  publicSlotsResponseSchema,
  utcMsToLocal,
} from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import { config } from '../support/session-http.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let limitedApp: Awaited<ReturnType<typeof createApp>> | undefined;
let port: number;
let conversation: string;
const tokens = new Set<string>();
const phone = '+84901234123';
const nationalPhone = '0901234123';
const note = 'private-note-booking-sweep';
const digest = (token: string) =>
  createHash('sha256').update(Buffer.from(token, 'base64url')).digest();

async function issue({
  appointment = null,
  expired = false,
}: {
  appointment?: string | null;
  expired?: boolean;
} = {}) {
  // The prefix is a canary for the global log scanner. Preserve a canonical base64url ending.
  const token = `BOOKINGSWEEP-${randomBytes(32).toString('base64url').slice(13)}`;
  tokens.add(token);
  await asOwnerTenant(f.tenant, (c) =>
    c.query(
      `INSERT INTO booking_links
       (id,tenant_id,customer_id,branch_id,conversation_id,purpose,appointment_id,token_digest,
        created_at,expires_at,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()-interval '2 hours',
         now()+CASE WHEN $9 THEN interval '-1 hour' ELSE interval '1 hour' END,$10)`,
      [
        uuid(),
        f.tenant,
        f.customer,
        f.branch,
        conversation,
        appointment ? 'proposal' : 'booking',
        appointment,
        digest(token),
        expired,
        f.actors.owner.userId,
      ],
    ),
  );
  return token;
}

beforeAll(async () => {
  f = await fixture();
  port = (f.app.getHttpServer().address() as AddressInfo).port;
  conversation = uuid();
  await withTenant(f.tenant, async (tx) => {
    const account = uuid();
    await tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}',
      '{"publicEnabled":true,"consentTextVersion":"v1"}'::jsonb)`);
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${conversation},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`);
    await tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx)
      VALUES (${uuid()},${f.tenant},${f.customer},'phone',${phone},${randomBytes(32)})`);
    await tx.execute(
      sql`UPDATE customers SET display_name=${'Khách ' + phone} WHERE id=${f.customer}`,
    );
  });
  await withTenant(f.foreignTenant, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}', '{"publicEnabled":true}'::jsonb)`,
    ),
  );
});

afterAll(async () => {
  try {
    await limitedApp?.close();
  } finally {
    await f?.close();
  }
});

type Allowed = { readonly [key: string]: Allowed | null };
type Route = { method: 'GET' | 'POST'; suffix: string; body?: unknown };
// Copied from public-booking-read-http. This fixture has no public branch phone configured.
const common = {
  tenant: { name: null, logoUrl: null },
  branch: { name: null, openingHoursToday: { opensAt: null, closesAt: null } },
} as const;
const bookingView = {
  ...common,
  kind: null,
  customer: { displayName: null, phoneMasked: null },
  services: {
    id: null,
    name: null,
    durationMinutes: null,
    requiresDoctor: null,
    referencePriceVnd: null,
  },
  performers: { id: null, displayName: null },
  consent: { version: null, text: null },
  booking: { minDate: null, maxDate: null },
  link: { expiresAt: null },
} as const;
const proposalView = {
  ...common,
  kind: null,
  service: { name: null, durationMinutes: null },
  originalStartsAt: null,
  proposedStartsAt: null,
  confirmBefore: null,
} as const;
const slots = {
  slots: { startsAt: null, endsAt: null },
  startMode: null,
  exactStartAllowed: null,
  slotStepMinutes: null,
} as const;
// Hold and request responses currently expose no UUID at all.
const hold = { startsAt: null, endsAt: null, expiresAt: null } as const;
const request = { status: null, startsAt: null, serviceName: null } as const;
const confirm = { status: null, startsAt: null } as const;
const uuidInText = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/i;

function allow(value: unknown, keys: Allowed | null, path = ''): void {
  if (keys === null) {
    expect(value === null || typeof value !== 'object', `expected scalar at ${path}`).toBe(true);
    if (typeof value === 'string' && uuidInText.test(value)) {
      // The read contract exposes only the exact fixture service and performer at these paths.
      const expected =
        path === 'services[].id'
          ? f.service
          : path === 'performers[].id'
            ? f.actors.staff.userId
            : undefined;
      expect(value === expected, `unexpected UUID at ${path}`).toBe(true);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const child of value) allow(child, keys, `${path}[]`);
    return;
  }
  expect(value !== null && typeof value === 'object', `expected object at ${path}`).toBe(true);
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const childPath = path ? `${path}.${key}` : key;
    expect(Object.hasOwn(keys, key), `unexpected key ${childPath}`).toBe(true);
    allow(child, keys[key]!, childPath);
  }
}

function expectNoSecrets(text: string, label: string) {
  expect(
    [phone, phone.slice(3), nationalPhone].some((value) => text.includes(value)),
    `${label} contains a full customer phone`,
  ).toBe(false);
  expect(text.includes(note), `${label} contains a customer note`).toBe(false);
  expect(
    [...tokens].some((token) => text.includes(token)),
    `${label} contains an issued booking token`,
  ).toBe(false);
}

function success(reply: Reply, status: number, keys: Allowed) {
  expect(reply.status).toBe(status);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.headers['referrer-policy']).toBe('no-referrer');
  // Walk raw JSON so unexpected properties cannot be stripped by parsing through a schema.
  const body = json(reply.text);
  allow(body, keys);
  expectNoSecrets(reply.text, 'response');
  return body;
}

it('sweeps all five public routes for uniform invalid links and allowlisted successful responses', async () => {
  // Put the proposal on a different day so the booking hold and proposal cannot collide.
  const start = Date.parse(f.body.startsAt);
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: new Date(start + 86400000).toISOString(),
  });
  expect(created.status).toBe(200);
  const appointment = json(created.text).id as string;
  const proposed = await f.call('owner', 'POST', `/appointments/${appointment}/propose`, {
    version: 1,
    startsAt: new Date(start + 90000000).toISOString(),
  });
  expect(proposed.status).toBe(200);
  const proposal = json(proposed.text).proposalLink as string;
  tokens.add(proposal);

  const active = await issue();
  const expired = await issue({ expired: true });
  const expiredProposal = await issue({ appointment, expired: true });
  const old = await issue();
  const oldProposal = await issue({ appointment });
  const slotQuery = `/slots?service=${f.service}&date=`;
  const routes = [
    { method: 'GET', suffix: '' },
    { method: 'GET', suffix: `${slotQuery}${utcMsToLocal(start).date}` },
    { method: 'POST', suffix: '/hold', body: { serviceId: f.service, startsAt: f.body.startsAt } },
    {
      method: 'POST',
      suffix: '/requests',
      body: {
        serviceId: f.service,
        consent: true,
        consentTextVersion: 'v1',
        contactPhone: phone,
        note,
      },
    },
    { method: 'POST', suffix: '/proposal/confirm', body: {} },
  ] as const satisfies readonly Route[];
  const [viewRoute, slotsRoute, holdRoute, requestRoute, confirmRoute] = routes;
  const call = (route: Route, token: string, host = 'write.spa.localhost') =>
    send(port, route.method, host, `/public/booking/${encodeURIComponent(token)}${route.suffix}`, {
      body: JSON.stringify(route.body),
      headers: { 'idempotency-key': 'hardening-sweep' },
    });
  success(await call(viewRoute, old), 200, bookingView);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE booking_links SET revoked_at=clock_timestamp()
      WHERE token_digest IN (${digest(old)},${digest(oldProposal)})`),
  );
  const unknown = randomBytes(32).toString('base64url');
  const reference = new Map<string, string>();
  for (const route of routes) {
    const isProposal = route === confirmRoute;
    for (const [state, token, host] of [
      ['unknown', unknown],
      ['other tenant host', isProposal ? proposal : active, 'foreign.spa.localhost'],
      ['expired', isProposal ? expiredProposal : expired],
      ['revoked', isProposal ? oldProposal : old],
      ['too short', 'bad'],
      ['non-base64url', '!'.repeat(43)],
    ] as const) {
      const label = `${route.method} ${route.suffix || '/'} · ${state}`;
      const reply = await call(route, token, host);
      expect(reply.status, label).toBe(404);
      expect(reply.headers['content-type']).toContain('application/problem+json');
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.headers['referrer-policy']).toBe('no-referrer');
      expectNoSecrets(reply.text, label);
      expect(
        JSON.stringify(json(reply.text)) ===
          JSON.stringify({
            type: 'about:blank',
            title: 'Not Found',
            status: 404,
            code: 'BOOKING_LINK_INVALID',
            instance: '/public/booking/:token',
            requestId: '',
          }),
        `${label} must use the generic invalid-link problem`,
      ).toBe(true);
      if (!reference.has(route.method)) reference.set(route.method, reply.text);
      expect(
        reply.text === reference.get(route.method),
        `${label} must match the unknown link body byte for byte`,
      ).toBe(true);
    }
  }

  const replacement = await issue();
  expect(replacement === old).toBe(false);
  const book = publicBookingViewSchema.parse(
    success(await call(viewRoute, replacement), 200, bookingView),
  );
  expect(book.kind).toBe('booking');
  const revoked = await call(viewRoute, old);
  expect(revoked.status).toBe(404);
  expect(revoked.text === reference.get('GET')).toBe(true);
  const offer = publicBookingViewSchema.parse(
    success(await call(viewRoute, proposal), 200, proposalView),
  );
  expect(offer.kind).toBe('proposal');
  const available = publicSlotsResponseSchema.parse(
    success(await call(slotsRoute, replacement), 200, slots),
  );
  expect(available.slots).toContainEqual(expect.objectContaining({ startsAt: f.body.startsAt }));
  const empty = { ...slotsRoute, suffix: `${slotQuery}2099-01-01` };
  expect(success(await call(empty, replacement), 200, slots)).toEqual({
    slots: [],
    startMode: 'step',
    exactStartAllowed: false,
    slotStepMinutes: 15,
  });
  publicHoldResponseSchema.parse(success(await call(holdRoute, replacement), 200, hold));
  publicBookingRequestResponseSchema.parse(
    success(await call(requestRoute, replacement), 201, request),
  );
  expect(success(await call(confirmRoute, proposal), 200, confirm)).toEqual({
    status: 'confirmed',
    startsAt: new Date(start + 90000000).toISOString(),
  });
});

it('enforces separate per-address and per-token boundaries over HTTP', async () => {
  const rate = { ip: { max: 2, windowSeconds: 60 }, token: { max: 3, windowSeconds: 120 } };
  const bookingPublicRateLimits = loadApiConfig({
    ...process.env,
    NODE_ENV: 'test',
    BOOKING_PUBLIC_RATE_LIMITS: JSON.stringify({ read: rate }),
  }).bookingPublicRateLimits;
  limitedApp = await createApp(
    { ...config, trustProxy: ['127.0.0.1'], bookingPublicRateLimits },
    createLogger('warn', { write: () => undefined }),
    [],
    { tenantResolver: { resolve: async () => f.tenant } },
  );
  await limitedApp.listen(0, '127.0.0.1');
  const limitedPort = (limitedApp.getHttpServer().address() as AddressInfo).port;
  const [a, b, c] = await Promise.all([issue(), issue(), issue()]);
  const read = (token: string, ip: string) =>
    send(limitedPort, 'GET', 'write.spa.localhost', `/public/booking/${token}`, {
      headers: { 'x-forwarded-for': ip },
    });
  const limited = (reply: Reply, windowSeconds: number) => {
    expect(reply.status).toBe(429);
    expect(reply.headers['content-type']).toContain('application/problem+json');
    expect(reply.headers['retry-after']).toMatch(/^[1-9]\d*$/);
    expect(Number(reply.headers['retry-after'])).toBeLessThanOrEqual(windowSeconds);
    expectNoSecrets(reply.text, 'rate-limit problem');
    expect(json(reply.text)).toEqual({
      type: 'about:blank',
      title: 'Too Many Requests',
      status: 429,
      code: 'RATE_LIMITED',
      instance: '/public/booking/:token',
      requestId: reply.headers['x-request-id'],
    });
  };
  success(await read(a, '203.0.113.1'), 200, bookingView);
  success(await read(b, '203.0.113.1'), 200, bookingView); // Exactly at the address limit.
  limited(await read(c, '203.0.113.1'), rate.ip.windowSeconds);
  success(await read(c, '203.0.113.2'), 200, bookingView);
  success(await read(c, '203.0.113.2'), 200, bookingView);
  success(await read(c, '203.0.113.3'), 200, bookingView); // Exactly at the token limit.
  limited(await read(c, '203.0.113.4'), rate.token.windowSeconds);
  success(await read(b, '203.0.113.4'), 200, bookingView);
});

it('keeps issued tokens, full phones and customer notes out of the sweep log tee', ({ skip }) => {
  const dir = process.env.TEST_LOG_DIR;
  if (!dir) return skip(true, 'TEST_LOG_DIR is unset; run with the API log tee enabled');
  const hash = createHash('sha1').update(expect.getState().testPath!).digest('hex').slice(0, 12);
  const lines = readFileSync(join(dir, `${process.pid}-${hash}.ndjson`), 'utf8')
    .trim()
    .split('\n');
  expect(tokens.size).toBeGreaterThan(0);
  expect(lines.some((line) => line.includes('/public/booking/:token'))).toBe(true);
  for (const [index, line] of lines.entries()) expectNoSecrets(line, `tee line ${index + 1}`);
});
