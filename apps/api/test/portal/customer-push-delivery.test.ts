// S12-03c; CLAUDE.md invariants 1, 2, 7: the customer_push.appointment runner against a real
// database as spa_app and a fake transport (no push service is ever reached). Everything is
// re-checked at send time: live session, owner, portal state, appointment state, privacy.
// Synthetic endpoints and keys only; none may reach a log line.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import {
  type CustomerPushKind,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import {
  createCustomerPushHandlers,
  enqueueCustomerPush,
} from '../../src/modules/portal/push/customer-push.job.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { asOwnerTenant, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { seedAccount, seedExpiredSession, seedSession } from './portal-account.fixture.js';
import { freshPhone, OLD } from './portal-flow.fixture.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
let f: World;
let crypto: CryptoService;
const NAME = 'Nguyen Thi Private';
const KIND: CustomerPushKind = 'appointment_confirmed';
const secrets: string[] = [];
/** endpoint -> payload objects the fake transport was given. */
const sent = new Map<string, Record<string, unknown>[]>();
let behaviour: (endpoint: string) => Promise<void> | void = () => undefined;
const transport: PushTransport = async (subscription, payload) => {
  await behaviour(subscription.endpoint);
  const list = sent.get(subscription.endpoint) ?? [];
  list.push(JSON.parse(payload) as Record<string, unknown>);
  sent.set(subscription.endpoint, list);
  return { statusCode: 201 };
};
const pushConfig = {
  push: {
    publicKey: 'synthetic-customer-public-key',
    subject: 'mailto:synthetic@spamkt.vn',
    privateKey: () => 'synthetic-customer-private-key',
  },
  pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 1 },
} as const;

const handlers = (over: Partial<Parameters<typeof createCustomerPushHandlers>[0]> = {}) =>
  createCustomerPushHandlers({ config: pushConfig, crypto, transport, ...over })[
    'customer_push.appointment'
  ]![1] as JobRunner;
const jobOf = (tenantId: string): Parameters<JobRunner['run']>[1] => ({
  tenantId,
  jobId: uuid(),
  inTenant: (fn) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});
const run = (
  tenantId: string,
  appointmentId: string,
  kind: CustomerPushKind | string = KIND,
  runner: JobRunner = handlers(),
) => runner.run({ appointmentId, kind }, jobOf(tenantId));

const point = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e.getPublicKey().toString('base64url');
};

async function enablePortal(actor: 'owner' | 'ownerB', enabled: boolean) {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled,
  });
  expect(reply.status, reply.text).toBe(200);
}

beforeAll(async () => {
  f = await portalWorld();
  await enablePortal('owner', true);
  await enablePortal('ownerB', true);
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await f?.close();
});

interface Customer {
  readonly tenantId: string;
  readonly accountId: string;
  readonly customerId: string;
  readonly phone: string;
}
const newCustomer = async (tenantId: string): Promise<Customer> => {
  const phone = freshPhone();
  const seeded = await seedAccount(crypto, tenantId, { phone, password: OLD, fullName: NAME });
  return { ...seeded, phone };
};
/** A device of a session, encrypted for real. `asOwner`: a row the app could not insert. */
async function addDevice(who: Customer, sessionId: string, asOwner = false) {
  const id = uuid();
  const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
  const p256dh = point();
  const auth = randomBytes(16).toString('base64url');
  secrets.push(endpoint, p256dh, auth);
  const bidx = randomBytes(32);
  const seal = (tx: Tx, column: string, v: string) =>
    crypto.encrypt(
      tx,
      who.tenantId,
      `customer_push_subscriptions.${column}:${id}`,
      new Sensitive(Buffer.from(v, 'utf8')),
    );
  const sealed = await withTenant(who.tenantId, async (tx) => ({
    e: await seal(tx, 'endpoint_enc', endpoint),
    p: await seal(tx, 'p256dh_enc', p256dh),
    a: await seal(tx, 'auth_enc', auth),
  }));
  const insert = sql`INSERT INTO customer_push_subscriptions
    (id, tenant_id, customer_account_id, customer_session_id, endpoint_enc, p256dh_enc, auth_enc,
     key_version, endpoint_bidx)
    VALUES (${id}::uuid, ${who.tenantId}::uuid, ${who.accountId}::uuid, ${sessionId}::uuid,
      ${sealed.e}, ${sealed.p}, ${sealed.a}, 1, ${bidx})`;
  if (asOwner)
    await asOwnerTenant(who.tenantId, (c) =>
      c.query(
        `INSERT INTO customer_push_subscriptions
          (id, tenant_id, customer_account_id, customer_session_id, endpoint_enc, p256dh_enc,
           auth_enc, key_version, endpoint_bidx) VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8)`,
        [id, who.tenantId, who.accountId, sessionId, sealed.e, sealed.p, sealed.a, bidx],
      ),
    );
  else await withTenant(who.tenantId, (tx) => tx.execute(insert));
  return { id, endpoint };
}
/** A customer with `n` live sessions, one device each. */
async function withDevices(tenantId: string, n = 1) {
  const who = await newCustomer(tenantId);
  const devices = [];
  for (let i = 0; i < n; i += 1) {
    const session = await seedSession(tenantId, who.accountId);
    devices.push({ ...(await addDevice(who, session.sessionId)), sessionId: session.sessionId });
  }
  return { who, devices };
}

/** An appointment of the customer in tenant A or B (rows the booking FKs need are ensured). */
async function appointment(who: Customer, status: string, startsInMinutes = 120): Promise<string> {
  const a = who.tenantId === f.ta;
  const branch = a ? f.branchA : f.foreignBranch;
  const service = a ? f.svc : f.foreignService;
  const staff = f.actors[a ? 'owner' : 'ownerB'].userId;
  const id = uuid();
  await withTenant(who.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${who.tenantId}::uuid, ${branch}::uuid, ${service}::uuid) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${who.tenantId}::uuid, ${branch}::uuid, ${staff}::uuid) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO appointments
      (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, status, source, created_by,
       starts_at, ends_at, blocked_until, proposed_starts_at, proposed_ends_at, proposed_expires_at)
      VALUES (${id}::uuid, ${who.tenantId}::uuid, ${who.customerId}::uuid, ${branch}::uuid,
        ${service}::uuid, ${staff}::uuid, ${status}, 'staff', ${staff}::uuid,
        now() + make_interval(mins => ${startsInMinutes}),
        now() + make_interval(mins => ${startsInMinutes + 30}),
        now() + make_interval(mins => ${startsInMinutes + 35}),
        ${status === 'proposed' ? sql`now() + interval '1 day'` : sql`NULL::timestamptz`},
        ${status === 'proposed' ? sql`now() + interval '1 day 30 minutes'` : sql`NULL::timestamptz`},
        ${status === 'proposed' ? sql`now() + interval '2 hours'` : sql`NULL::timestamptz`})`);
  });
  return id;
}
const setStatus = (tenantId: string, id: string, status: string) =>
  asOwnerTenant(tenantId, (c) =>
    c.query('UPDATE appointments SET status = $2, updated_at = now() WHERE id = $1', [id, status]),
  );
const got = (endpoint: string) => sent.get(endpoint) ?? [];
const rowsLeft = (tenantId: string, ids: string[]) =>
  withTenant(tenantId, async (tx) =>
    (
      await tx.execute<{ id: string }>(
        sql`SELECT id::text FROM customer_push_subscriptions ORDER BY id`,
      )
    ).rows
      .map((r) => r.id)
      .filter((id) => ids.includes(id)),
  );

describe('customer_push.appointment runner', () => {
  it("pushes to the owner's two devices once each; nobody else gets anything", async () => {
    const a = await withDevices(f.ta, 2);
    const sameTenant = await withDevices(f.ta); // customer B of the same tenant
    const otherTenant = await withDevices(f.tb);
    const id = await appointment(a.who, 'confirmed');
    await run(f.ta, id);
    for (const d of a.devices) {
      expect(got(d.endpoint)).toHaveLength(1);
      expect(got(d.endpoint)[0]).toMatchObject({ v: 1, kind: KIND, id });
    }
    expect(got(sameTenant.devices[0]!.endpoint)).toEqual([]);
    expect(got(otherTenant.devices[0]!.endpoint)).toEqual([]);
  });

  it('a job of tenant B for the appointment of tenant A sends nothing', async () => {
    const a = await withDevices(f.ta);
    const id = await appointment(a.who, 'confirmed');
    await run(f.tb, id);
    expect(got(a.devices[0]!.endpoint)).toEqual([]);
  });

  it('staff push_subscriptions never receive it', async () => {
    const a = await withDevices(f.ta);
    const staff = f.actors.owner;
    const staffEndpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
    await withTenant(f.ta, async (tx) => {
      const id = uuid();
      const seal = (column: string, v: string) =>
        crypto.encrypt(
          tx,
          f.ta,
          `push_subscriptions.${column}:${id}`,
          new Sensitive(Buffer.from(v, 'utf8')),
        );
      await tx.execute(sql`INSERT INTO push_subscriptions (id, tenant_id, user_id, session_id,
          platform, device_label, endpoint_enc, p256dh_enc, auth_enc, key_version, endpoint_bidx)
        VALUES (${id}::uuid, ${f.ta}::uuid, ${staff.userId}::uuid, ${staff.sid}::uuid, 'android',
          'Android', ${await seal('endpoint_enc', staffEndpoint)},
          ${await seal('p256dh_enc', point())}, ${await seal('auth_enc', 'staff-auth')}, 1,
          ${randomBytes(32)})`);
    });
    await run(f.ta, await appointment(a.who, 'confirmed'));
    expect(got(staffEndpoint)).toEqual([]);
    expect(got(a.devices[0]!.endpoint)).toHaveLength(1);
  });

  it('a revoked session gets nothing, even with a row inserted as the owner', async () => {
    const who = await newCustomer(f.ta);
    const live = await seedSession(f.ta, who.accountId);
    const revoked = await seedSession(f.ta, who.accountId);
    await withTenant(f.ta, (tx) => revokeSession(tx, revoked.sessionId, 'logout'));
    const liveDevice = await addDevice(who, live.sessionId);
    const deadDevice = await addDevice(who, revoked.sessionId, true);
    await run(f.ta, await appointment(who, 'confirmed'));
    expect(got(liveDevice.endpoint)).toHaveLength(1);
    expect(got(deadDevice.endpoint)).toEqual([]);
  });

  it('an expired session gets nothing', async () => {
    const who = await newCustomer(f.ta);
    await seedExpiredSession(f.ta, who.accountId);
    const expired = await withTenant(f.ta, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text FROM customer_sessions
        WHERE customer_account_id = ${who.accountId}::uuid AND expires_at < now()`);
      return rows[0]!.id;
    });
    const device = await addDevice(who, expired, true);
    await run(f.ta, await appointment(who, 'confirmed'));
    expect(got(device.endpoint)).toEqual([]);
  });

  it('a portal that is disabled sends nothing', async () => {
    const a = await withDevices(f.ta);
    const id = await appointment(a.who, 'confirmed');
    await enablePortal('owner', false);
    try {
      await run(f.ta, id);
      expect(got(a.devices[0]!.endpoint)).toEqual([]);
    } finally {
      await enablePortal('owner', true);
    }
    await run(f.ta, id);
    expect(got(a.devices[0]!.endpoint)).toHaveLength(1);
  });

  it('merged: the device of the merged account gets nothing, the kept account does', async () => {
    const merged = await withDevices(f.ta);
    const kept = await withDevices(f.ta);
    const id = await appointment(merged.who, 'confirmed');
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${kept.who.customerId}::uuid,
        merged_at = now() WHERE id = ${merged.who.customerId}::uuid`),
    );
    await run(f.ta, id);
    expect(got(merged.devices[0]!.endpoint)).toEqual([]);
    expect(got(kept.devices[0]!.endpoint)).toHaveLength(1);
    expect(got(kept.devices[0]!.endpoint)[0]).toMatchObject({ id });
  });

  it('an appointment whose status moved on before the run sends nothing', async () => {
    const a = await withDevices(f.ta);
    const id = await appointment(a.who, 'confirmed');
    await setStatus(f.ta, id, 'cancelled');
    await run(f.ta, id, 'appointment_confirmed');
    expect(got(a.devices[0]!.endpoint)).toEqual([]);
    await run(f.ta, id, 'appointment_cancelled'); // the state the kind is about: pushed
    expect(got(a.devices[0]!.endpoint)).toHaveLength(1);
  });

  it('a reminder after the start sends nothing, before it does', async () => {
    const a = await withDevices(f.ta);
    const past = await appointment(a.who, 'confirmed', -60);
    await run(f.ta, past, 'appointment_reminder');
    expect(got(a.devices[0]!.endpoint)).toEqual([]);
    const future = await appointment(a.who, 'confirmed', 90);
    await run(f.ta, future, 'appointment_reminder');
    expect(got(a.devices[0]!.endpoint)).toHaveLength(1);
  });

  it('a campaign kind or a malformed job is refused without sending', async () => {
    const a = await withDevices(f.ta);
    const id = await appointment(a.who, 'confirmed');
    await run(f.ta, id, 'campaign_started');
    await run(f.ta, id, 'mention');
    await handlers().run({ appointmentId: 'not-a-uuid', kind: KIND }, jobOf(f.ta));
    await handlers().run({ kind: KIND }, jobOf(f.ta));
    expect(got(a.devices[0]!.endpoint)).toEqual([]);
    await expect(
      withTenant(f.ta, (tx) => enqueueCustomerPush(tx, id, 'campaign_started' as never, '1')),
    ).rejects.toThrow();
  });

  it('no push config, or delivery switched off, sends nothing', async () => {
    const a = await withDevices(f.ta);
    const id = await appointment(a.who, 'confirmed');
    await run(f.ta, id, KIND, handlers({ config: { ...pushConfig, push: undefined } }));
    await run(
      f.ta,
      id,
      KIND,
      handlers({
        config: { ...pushConfig, pushDelivery: { ...pushConfig.pushDelivery, enabled: false } },
      }),
    );
    await run(
      f.ta,
      id,
      KIND,
      handlers({
        config: { ...pushConfig, pushDelivery: { ...pushConfig.pushDelivery, userCap: 0 } },
      }),
    );
    expect(got(a.devices[0]!.endpoint)).toEqual([]);
  });

  it('privacy on: no time, service, phone or name; privacy off: a fixed body, still none', async () => {
    const a = await withDevices(f.ta);
    const id = await appointment(a.who, 'confirmed');
    await withTenant(f.ta, (tx) => updateTenantProfile(tx, f.ta, { pushPrivacy: true }));
    await run(f.ta, id);
    await withTenant(f.ta, (tx) => updateTenantProfile(tx, f.ta, { pushPrivacy: false }));
    await run(f.ta, id);
    const pushes = got(a.devices[0]!.endpoint);
    expect(pushes).toHaveLength(2);
    expect(pushes[0]!.body).toBe(`Bạn có thông báo mới từ ${pushes[0]!.title}`);
    expect(pushes[1]!.body).toBe('Lịch hẹn của bạn đã được xác nhận');
    const text = JSON.stringify(pushes);
    for (const forbidden of [
      NAME,
      a.who.customerId,
      a.who.phone,
      a.who.phone.slice(3),
      'Portal service',
    ])
      expect(text.includes(forbidden), forbidden).toBe(false);
    expect(Object.keys(pushes[0]!).sort()).toEqual(['body', 'id', 'kind', 'title', 'v']);
    await withTenant(f.ta, (tx) => updateTenantProfile(tx, f.ta, { pushPrivacy: true }));
  });

  it('404/410 deletes the device unless it registered again; 500 keeps it; nothing is rethrown', async () => {
    const a = await withDevices(f.ta, 4);
    const [gone404, gone410, moved, failing] = a.devices as [
      (typeof a.devices)[0],
      (typeof a.devices)[0],
      (typeof a.devices)[0],
      (typeof a.devices)[0],
    ];
    const id = await appointment(a.who, 'confirmed');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    behaviour = async (endpoint) => {
      if (endpoint === moved.endpoint)
        await withTenant(f.ta, (tx) =>
          tx.execute(sql`UPDATE customer_push_subscriptions SET updated_at = clock_timestamp()
            WHERE id = ${moved.id}::uuid`),
        );
      const statusCode = {
        [gone404.endpoint]: 404,
        [gone410.endpoint]: 410,
        [moved.endpoint]: 410,
        [failing.endpoint]: 500,
      }[endpoint];
      if (statusCode !== undefined)
        throw Object.assign(new Error(`failed ${endpoint}`), { statusCode });
    };
    try {
      await expect(run(f.ta, id)).resolves.toBeUndefined();
    } finally {
      behaviour = () => undefined;
    }
    const lines = [log, warn, info].flatMap((spy) => spy.mock.calls.map((c) => c.join(' ')));
    log.mockRestore();
    warn.mockRestore();
    info.mockRestore();
    for (const secret of secrets) expect(lines.some((l) => l.includes(secret))).toBe(false);
    expect(
      await rowsLeft(
        f.ta,
        a.devices.map((d) => d.id),
      ),
    ).toEqual([moved.id, failing.id].sort());
  });

  it('a tenant suspended after the session began sends nothing, and the cutoff outlives reactivation', async () => {
    const old = await withDevices(f.tb);
    const id = await appointment(old.who, 'confirmed');
    await setTenantStatus(f.tb, 'suspended');
    await run(f.tb, id);
    expect(got(old.devices[0]!.endpoint)).toEqual([]);
    await setTenantStatus(f.tb, 'active');
    await run(f.tb, id);
    expect(got(old.devices[0]!.endpoint)).toEqual([]); // the old session stays dead
    const session = await seedSession(f.tb, old.who.accountId);
    const fresh = await addDevice(old.who, session.sessionId);
    await run(f.tb, id);
    expect(got(fresh.endpoint)).toHaveLength(1);
  });
});

describe('enqueueCustomerPush', () => {
  it('the same appointment, kind and mark twice leaves one outbox row with the derived id', async () => {
    const who = await newCustomer(f.ta);
    const id = await appointment(who, 'confirmed');
    const jobId = uuidv5(`${id}/customer-push/${KIND}/7`, uuidv5.URL);
    await withTenant(f.ta, (tx) => enqueueCustomerPush(tx, id, KIND, '7'));
    await withTenant(f.ta, (tx) => enqueueCustomerPush(tx, id, KIND, '7'));
    const rows = await withTenant(
      f.ta,
      async (tx) =>
        (
          await tx.execute<{
            id: string;
            payload: Record<string, unknown>;
          }>(sql`SELECT id::text, payload
          FROM outbox_events WHERE event_type = 'queue.job' AND id = ${jobId}::uuid`)
        ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({
      type: 'customer_push.appointment',
      data: { appointmentId: id, kind: KIND },
    });
  });
});
