import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { createApp } from '../../src/app.module.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { config, openSession } from '../support/session-http.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { send } from '../support/http.js';
import {
  fixture,
  json,
  withTenant,
  setStartMode,
  sql,
  uuid,
} from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
// Nest apps share the process-wide DB pool; close auxiliary apps only after all tests.
const auxiliaryApps: Awaited<ReturnType<typeof createApp>>[] = [];
let port: number,
  id: string,
  token: string,
  proposedStart: string,
  sequence = 0;
const secrets: string[] = ['+84912345678', '0912345678'];
const digest = (value: string) =>
  createHash('sha256').update(Buffer.from(value, 'base64url')).digest();
const remember = (value: string) => {
  secrets.push(
    value,
    ...['hex', 'base64', 'base64url'].map((encoding) =>
      digest(value).toString(encoding as BufferEncoding),
    ),
  );
  return value;
};
const confirm = (value = token, host = 'write', origin?: string) =>
  send(port, 'POST', `${host}.spa.localhost`, `/public/booking/${value}/proposal/confirm`, {
    body: '{}',
    headers: origin ? { origin } : {},
  });
const state = () =>
  withTenant(f.tenant, async (tx) => ({
    row: (await tx.execute(sql`SELECT * FROM appointments WHERE id=${id}`)).rows[0],
    events: (
      await tx.execute(
        sql`SELECT payload FROM outbox_events WHERE event_type='appointment.confirmed' AND payload->>'appointmentId'=${id}`,
      )
    ).rows,
    history: (
      await tx.execute(
        sql`SELECT actor_kind,actor_user_id FROM appointment_status_history WHERE appointment_id=${id} AND to_status='confirmed'`,
      )
    ).rows,
    audit: (
      await tx.execute(
        sql`SELECT actor_kind,"after" FROM audit_logs WHERE object_id=${id} AND action='appointment.status_changed' AND "after"->>'to'='confirmed'`,
      )
    ).rows,
    link: (
      await tx.execute(
        sql`SELECT revoked_at FROM booking_links WHERE token_digest=${digest(token)}`,
      )
    ).rows[0],
    holds: (
      await tx.execute(
        sql`SELECT released_at FROM appointment_holds WHERE appointment_id=${id} AND kind='proposal'`,
      )
    ).rows,
  }));
beforeAll(async () => {
  f = await fixture();
  port = (f.app.getHttpServer().address() as AddressInfo).port;
  await withTenant(f.tenant, async (tx) => {
    const account = uuid();
    await tx.execute(
      sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}', '{"publicEnabled":true}'::jsonb)`,
    );
    await tx.execute(
      sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx) VALUES (${uuid()},${f.tenant},${f.customer},'phone',${secrets[0]},${randomBytes(32)})`,
    );
    await tx.execute(
      sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by) VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at) VALUES (${uuid()},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`,
    );
  });
});
beforeEach(async () => {
  // Suspension permanently cuts off existing sessions, even after reactivation.
  // f.call reads this actor's bearer token, so each setup needs a fresh session.
  Object.assign(f.actors.owner, await openSession(f.tenant, f.actors.owner.userId));
  sequence += 1;
  const startsAt = new Date(Date.parse(f.body.startsAt) + sequence * 86400000).toISOString();
  proposedStart = new Date(Date.parse(startsAt) + 3600000).toISOString();
  const created = await f.call('owner', 'POST', '/appointments', { ...f.body, startsAt });
  expect(created.status, created.text).toBe(200);
  id = json(created.text).id as string;
  const proposed = await f.call('owner', 'POST', `/appointments/${id}/propose`, {
    version: 1,
    startsAt: proposedStart,
  });
  expect(proposed.status, proposed.text).toBe(200);
  token = remember(json(proposed.text).proposalLink as string);
});
afterAll(async () => {
  try {
    for (const app of auxiliaryApps) await app.close();
  } finally {
    await f?.close();
  }
});
it('confirms once at the proposed time with customer history, anonymous audit and one outbox event', async () => {
  const response = await confirm();
  expect(response.status, response.text).toBe(200);
  expect(json(response.text)).toEqual({ status: 'confirmed', startsAt: proposedStart });
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  const saved = await state();
  expect(saved.row).toMatchObject({
    status: 'confirmed',
    version: 3,
    proposed_starts_at: null,
    proposed_ends_at: null,
    proposed_expires_at: null,
  });
  expect(new Date(saved.row!.starts_at as string).toISOString()).toBe(proposedStart);
  expect(new Date(saved.row!.ends_at as string).getTime()).toBe(
    Date.parse(proposedStart) + 1800000,
  );
  expect(new Date(saved.row!.blocked_until as string).getTime()).toBe(
    Date.parse(proposedStart) + 2100000,
  );
  expect(saved.events).toEqual([{ payload: { appointmentId: id } }]);
  expect(saved.history).toEqual([{ actor_kind: 'customer', actor_user_id: null }]);
  expect(saved.audit).toEqual([
    { actor_kind: 'anonymous', after: { from: 'proposed', to: 'confirmed' } },
  ]);
  expect(saved.link!.revoked_at).toBeTruthy();
  expect(saved.holds.length).toBeGreaterThan(0);
  expect(saved.holds.every((h) => h.released_at !== null)).toBe(true);
  const repeat = await confirm();
  expect(repeat.status).toBe(404);
  expect(repeat.text).toBe((await confirm('bad')).text);
  expect(await state()).toEqual(saved);
});
it('serializes concurrent confirmations and commits exactly once', async () => {
  const replies = await Promise.all([confirm(), confirm()]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 404]);
  const saved = await state();
  expect(saved.events).toHaveLength(1);
  expect(saved.history).toHaveLength(1);
});
it('still confirms when public booking is disabled', async () => {
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking,publicEnabled}','false')`,
    ),
  );
  try {
    const r = await confirm();
    expect(r.status, r.text).toBe(200);
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking,publicEnabled}','true')`,
      ),
    );
  }
});
it('blocks suspended tenants without mutation', async () => {
  const before = await state();
  await asOwnerTenant(f.tenant, (c) =>
    c.query(`UPDATE tenants SET status='suspended' WHERE id=$1`, [f.tenant]),
  );
  try {
    const r = await confirm();
    expect(r.status, r.text).toBe(403);
    expect(json(r.text).code).toBe('BOOKING_DISABLED');
    expect(await state()).toEqual(before);
  } finally {
    await asOwnerTenant(f.tenant, (c) =>
      c.query(`UPDATE tenants SET status='active' WHERE id=$1`, [f.tenant]),
    );
  }
});
it.each([false, true])(
  'keeps proposed on collision, released proposal hold = %s',
  async (release) => {
    await withTenant(f.tenant, async (tx) => {
      if (release)
        await tx.execute(
          sql`UPDATE appointment_holds SET released_at=clock_timestamp() WHERE appointment_id=${id}`,
        );
      // Deliberately bypass staff availability checks to model a competing occupied slot.
      await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${uuid()},${f.tenant},${f.unassigned},${f.branch},${f.service},${f.actors.staff.userId},${f.resource},${new Date(proposedStart)},${new Date(Date.parse(proposedStart) + 1800000)},${new Date(Date.parse(proposedStart) + 2100000)},'confirmed','staff',${f.actors.owner.userId})`);
    });
    const before = await state();
    const r = await confirm();
    expect(r.status, r.text).toBe(409);
    expect(json(r.text).code).toBe('SLOT_TAKEN');
    expect(await state()).toEqual(before);
    expect(before.row!.status).toBe('proposed');
  },
);
it('customer proposal confirm never overrides a collision, even under staff_override (S18-02b)', async () => {
  const policy = (value: string) =>
    withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('overlapPolicy', ${value}::text))`,
      ),
    );
  await policy('staff_override');
  try {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE appointment_holds SET released_at=clock_timestamp() WHERE appointment_id=${id}`,
      );
      // Deliberately bypass staff availability checks to model a competing occupied slot.
      await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${uuid()},${f.tenant},${f.unassigned},${f.branch},${f.service},${f.actors.staff.userId},${f.resource},${new Date(proposedStart)},${new Date(Date.parse(proposedStart) + 1800000)},${new Date(Date.parse(proposedStart) + 2100000)},'confirmed','staff',${f.actors.owner.userId})`);
    });
    const before = await state();
    const r = await confirm();
    expect(r.status, r.text).toBe(409);
    expect(json(r.text).code).toBe('SLOT_TAKEN');
    expect(await state()).toEqual(before);
    expect(before.row!.status).toBe('proposed');
    const overrides = await withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT id FROM audit_logs WHERE action='appointment.overlap_override'`,
          )
        ).rows,
    );
    expect(overrides).toHaveLength(0);
  } finally {
    await policy('block');
  }
});
it('confirms using appointment allocation if the proposal hold was released', async () => {
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE appointment_holds SET released_at=clock_timestamp() WHERE appointment_id=${id}`,
    ),
  );
  const r = await confirm();
  expect(r.status, r.text).toBe(200);
});
it('rejects booking purpose, wrong tenant, malformed/expired/revoked tokens and foreign origin', async () => {
  const before = await state();
  expect((await confirm(token, 'write', 'http://evil.localhost')).status).toBe(403);
  const invalid = await confirm('bad');
  for (const value of [remember(randomBytes(32).toString('base64url'))]) {
    const r = await confirm(value);
    expect(r.status).toBe(404);
    expect(r.text).toBe(invalid.text);
  }
  const foreign = await confirm(token, 'foreign');
  expect(foreign.status).toBe(404);
  expect(foreign.text).toBe(invalid.text);
  const booking = remember(randomBytes(32).toString('base64url'));
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
    SELECT ${uuid()},tenant_id,customer_id,branch_id,conversation_id,'booking',${digest(booking)},expires_at,created_by FROM booking_links WHERE token_digest=${digest(token)}`),
  );
  expect((await confirm(booking)).text).toBe(invalid.text);
  expect(await state()).toEqual(before);
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE booking_links SET revoked_at=clock_timestamp() WHERE token_digest=${digest(token)}`,
    ),
  );
  expect((await confirm()).text).toBe(invalid.text);
  await asOwnerTenant(f.tenant, (c) =>
    c.query(
      `UPDATE booking_links SET revoked_at=NULL,created_at=now()-interval '2 days',expires_at=now()-interval '1 second' WHERE token_digest=$1`,
      [digest(token)],
    ),
  );
  expect((await confirm()).text).toBe(invalid.text);
});
it('returns 429 and integer Retry-After before lookup on every bucket, including both read routes', async () => {
  // A fresh tenant isolates both IP and token counters from earlier public requests.
  const limitedTenant = await createTestTenant();
  const limit = { ip: { max: 1, windowSeconds: 60 }, token: { max: 1, windowSeconds: 60 } };
  const limits = loadApiConfig({
    ...process.env,
    NODE_ENV: 'test',
    BOOKING_PUBLIC_RATE_LIMITS: JSON.stringify(
      Object.fromEntries(['read', 'hold', 'request', 'confirm'].map((b) => [b, limit])),
    ),
  }).bookingPublicRateLimits;
  const app = await createApp(
    { ...config, bookingPublicRateLimits: limits },
    createLogger('debug', {
      write: (line) => {
        f.logs.push(String(line));
      },
    }),
    [],
    { tenantResolver: { resolve: async () => limitedTenant } },
  );
  auxiliaryApps.push(app);
  await app.listen(0, '127.0.0.1');
  const limitedPort = (app.getHttpServer().address() as AddressInfo).port;
  for (const [method, route] of [
    ['GET', ''],
    ['POST', '/hold'],
    ['POST', '/requests'],
    ['POST', '/proposal/confirm'],
  ] as const) {
    const missing = remember(randomBytes(32).toString('base64url'));
    const call = (suffix: string = route) =>
      send(limitedPort, method, 'foreign.spa.localhost', `/public/booking/${missing}${suffix}`, {
        body: method === 'POST' ? '{}' : undefined,
      });
    expect((await call()).status).toBe(404);
    const r = await call();
    expect(r.status, r.text).toBe(429);
    expect(json(r.text).code).toBe('RATE_LIMITED');
    expect(r.headers['retry-after']).toMatch(/^[1-9]\d*$/);
    if (method === 'GET') expect((await call('/slots')).status).toBe(429);
  }
});

it('fails closed over HTTP when Redis cannot answer', async () => {
  const app = await createApp(
    { ...config, redis: { host: '127.0.0.1', port: 1 } },
    createLogger('debug', {
      write: (line) => {
        f.logs.push(String(line));
      },
    }),
    [],
    { tenantResolver: { resolve: async () => f.tenant } },
  );
  auxiliaryApps.push(app);
  await app.listen(0, '127.0.0.1');
  const p = (app.getHttpServer().address() as AddressInfo).port;
  for (const [method, suffix] of [
    ['GET', ''],
    ['GET', '/slots'],
    ['POST', '/hold'],
    ['POST', '/requests'],
    ['POST', '/proposal/confirm'],
  ] as const) {
    const r = await send(p, method, 'write.spa.localhost', `/public/booking/${token}${suffix}`, {
      body: method === 'POST' ? '{}' : undefined,
    });
    expect(r.status, r.text).toBe(503);
    expect(json(r.text).code).toBe('RATE_LIMIT_UNAVAILABLE');
  }
});
it('does not log any bearer token, digest encoding or full fixture phone', async () => {
  await confirm();
  expect(f.logs.length).toBeGreaterThan(0);
  // The API Vitest log-tee setup captures these same loggers for the global log scanner.
  const script = fileURLToPath(new URL('../support/log-scan.mjs', import.meta.url));
  const scanner = (await import(script)) as { scanLine(line: string): string[] };
  for (const line of f.logs) expect(scanner.scanLine(line)).toEqual([]);
  const lines = f.logs.join('');
  for (const secret of secrets) expect(lines.includes(secret)).toBe(false);
});

// S18-03b: the customer's confirmation rechecks the proposed start against the tenant start rule.
it('S18-03b: confirming an off-step proposal is refused in step mode and succeeds again in exact mode', async () => {
  await setStartMode(f.tenant, 'exact');
  try {
    const startsAt = new Date(Date.parse(f.body.startsAt) + 40 * 86400000).toISOString();
    const created = await f.call('owner', 'POST', '/appointments', { ...f.body, startsAt });
    expect(created.status, created.text).toBe(200);
    id = json(created.text).id as string;
    const proposed = await f.call('owner', 'POST', `/appointments/${id}/propose`, {
      version: 1,
      startsAt: new Date(Date.parse(startsAt) + 3600000 + 17 * 60_000).toISOString(),
    });
    expect(proposed.status, proposed.text).toBe(200);
    token = remember(json(proposed.text).proposalLink as string);
    await setStartMode(f.tenant, 'step');
    const refused = await confirm();
    expect(refused.status, refused.text).toBe(422);
    expect(json(refused.text).code).toBe('START_NOT_ON_STEP');
    const mid = await state();
    expect(mid.row).toMatchObject({ status: 'proposed' });
    expect(mid.link).toMatchObject({ revoked_at: null });
    await setStartMode(f.tenant, 'exact');
    const ok = await confirm();
    expect(ok.status, ok.text).toBe(200);
    expect((await state()).row).toMatchObject({ status: 'confirmed' });
  } finally {
    await setStartMode(f.tenant, 'step');
  }
});
