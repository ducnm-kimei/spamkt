import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { v5 as uuidv5 } from 'uuid';
import { sanitizeAuditEntry } from '../../src/modules/audit/audit-entry.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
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
let port: number;
let conversation: string;
const phone = '+84912345678';
const note = 'Private booking note';
const digest = (t: string) => createHash('sha256').update(Buffer.from(t, 'base64url')).digest();
async function link(customer = f.customer) {
  const token = randomBytes(32).toString('base64url');
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO booking_links
    (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
    VALUES (${uuid()},${f.tenant},${customer},${f.branch},${conversation},'booking',${digest(token)},now()+interval '1 day',${f.actors.owner.userId})`),
  );
  return token;
}
const post = (
  token: string,
  route: string,
  body: unknown,
  key: string | undefined = 'booking-key-001',
  host = 'write',
  origin?: string,
) =>
  send(port, 'POST', `${host}.spa.localhost`, `/public/booking/${token}/${route}`, {
    body: JSON.stringify(body),
    headers: { 'idempotency-key': key, ...(origin ? { origin } : {}) },
  });
const holdBody = () => ({ serviceId: f.service, startsAt: f.body.startsAt });
const requestBody = () => ({
  serviceId: f.service,
  consent: true,
  consentTextVersion: 'v1',
  contactPhone: '0912 345 678',
  note,
});
const snapshot = () =>
  withTenant(f.tenant, async (tx) => ({
    customers: (await tx.execute(sql`SELECT * FROM customers ORDER BY id`)).rows,
    identities: (await tx.execute(sql`SELECT * FROM customer_identities ORDER BY id`)).rows,
  }));
beforeAll(async () => {
  f = await fixture();
  port = (f.app.getHttpServer().address() as AddressInfo).port;
  conversation = uuid();
  await withTenant(f.tenant, async (tx) => {
    const account = uuid();
    await tx.execute(
      sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}', '{"publicEnabled":true,"consentTextVersion":"v1"}'::jsonb)`,
    );
    await tx.execute(
      sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by) VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at) VALUES (${conversation},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`,
    );
  });
});
afterAll(async () => {
  await f?.close();
});
it('races two customer links and converts once with private contact data and atomic audit/outbox', async () => {
  const tokens = [await link(), await link(f.unassigned)];
  const replies = await Promise.all(tokens.map((t) => post(t, 'hold', holdBody())));
  expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(json(replies.find((r) => r.status === 409)!.text).code).toBe('SLOT_TAKEN');
  const token = tokens[replies.findIndex((r) => r.status === 200)]!;
  const held = json(replies.find((r) => r.status === 200)!.text);
  expect(Object.keys(held).sort()).toEqual(['endsAt', 'expiresAt', 'startsAt']);
  const before = await snapshot();
  const first = await post(token, 'requests', requestBody());
  expect(first.status, first.text).toBe(201);
  expect(Object.keys(json(first.text)).sort()).toEqual(['serviceName', 'startsAt', 'status']);
  const appointmentId = await withTenant(f.tenant, async (tx) => {
    const row = (
      await tx.execute<{ id: string }>(sql`SELECT id::text FROM appointments
        WHERE booking_link_id=(SELECT id FROM booking_links WHERE token_digest=${digest(token)})`)
    ).rows[0]!;
    return row.id;
  });
  const jobs = () =>
    withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT id,payload FROM outbox_events
          WHERE event_type='queue.job' AND payload->'data'->>'appointmentId'=${appointmentId}
          ORDER BY payload->>'type'`)
        ).rows,
    );
  const expectedJobs = [
    {
      id: uuidv5(
        `${appointmentId.toLowerCase()}/notify/appointment_pending/appointment_pending`,
        uuidv5.URL,
      ),
      payload: {
        tenantId: f.tenant,
        type: 'appointment.notify',
        version: 1,
        jobId: uuidv5(
          `${appointmentId.toLowerCase()}/notify/appointment_pending/appointment_pending`,
          uuidv5.URL,
        ),
        data: { appointmentId, kind: 'appointment_pending' },
      },
    },
    {
      id: uuidv5(`${appointmentId}/pending_overdue`, uuidv5.URL),
      payload: {
        tenantId: f.tenant,
        type: 'booking.pending_overdue',
        version: 1,
        jobId: uuidv5(`${appointmentId}/pending_overdue`, uuidv5.URL),
        data: { appointmentId },
      },
    },
  ];
  expect(await jobs()).toEqual(expectedJobs);
  const replay = await post(token, 'requests', requestBody());
  expect(replay.status, replay.text).toBe(201);
  expect(replay.text).toBe(first.text);
  expect(await jobs()).toEqual(expectedJobs);
  expect(await snapshot()).toEqual(before);
  await withTenant(f.tenant, async (tx) => {
    const rows = (await tx.execute(sql`SELECT * FROM appointments WHERE source='booking_link'`))
      .rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'pending',
      contact_phone_e164: phone,
      consent_text_version: 'v1',
    });
    expect(rows[0]!.consented_at).toBeTruthy();
    expect(
      (await tx.execute(sql`SELECT * FROM outbox_events WHERE event_type='appointment.pending'`))
        .rows,
    ).toHaveLength(1);
    const audit = (
      await tx.execute(sql`SELECT * FROM audit_logs WHERE action='appointment.created'`)
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_kind).toBe('anonymous');
    const stored = JSON.stringify(
      (
        await tx.execute(
          sql`SELECT payload FROM outbox_events UNION ALL SELECT to_jsonb(a) FROM audit_logs a`,
        )
      ).rows,
    );
    for (const secret of [phone, note]) expect(stored).not.toContain(secret);
  });
  for (const route of ['hold', 'requests']) {
    const r = await post(
      token,
      route,
      route === 'hold' ? holdBody() : requestBody(),
      'different-key',
    );
    expect(r.status, r.text).toBe(409);
    expect(json(r.text).code).toBe('BOOKING_ALREADY_OPEN');
  }
  for (const secret of [phone, note, token]) expect(f.logs.join('')).not.toContain(secret);
});
it('rejects invalid bodies, stale consent, invalid phone, missing keys and foreign tenant/origin', async () => {
  const token = await link();
  for (const [body, status, code] of [
    [{ ...requestBody(), note: 'x'.repeat(501) }, 400, 'BAD_REQUEST'],
    [{ ...requestBody(), contactPhone: 'invalid' }, 422, 'INVALID_PHONE'],
    [{ ...requestBody(), consentTextVersion: 'v0' }, 409, 'CONSENT_TEXT_CHANGED'],
  ] as const) {
    const r = await post(token, 'requests', body);
    expect(r.status, r.text).toBe(status);
    expect(json(r.text).code).toBe(code);
  }
  expect((await post(token, 'requests', requestBody(), '')).status).toBe(400);
  expect((await post(token, 'hold', holdBody(), 'valid-key', 'foreign')).status).toBe(404);
  expect(
    (await post(token, 'hold', holdBody(), 'valid-key', 'write', 'http://evil.localhost')).status,
  ).toBe(403);
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking,publicEnabled}','false')`,
    ),
  );
  try {
    expect((await post(token, 'hold', holdBody())).status).toBe(403);
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking,publicEnabled}','true')`,
      ),
    );
  }
});
it('maps expired holds to 409', async () => {
  const token = await link();
  const body = {
    ...holdBody(),
    startsAt: new Date(Date.parse(f.body.startsAt) + 7200000).toISOString(),
  };
  const r = await post(token, 'hold', body);
  expect(r.status, r.text).toBe(200);
  await asOwnerTenant(f.tenant, (c) =>
    c.query(
      `UPDATE appointment_holds SET created_at=now()-interval '2 minutes',expires_at=now()-interval '1 second' WHERE booking_link_id=(SELECT id FROM booking_links WHERE token_digest=$1)`,
      [digest(token)],
    ),
  );
  const expired = await post(token, 'requests', requestBody());
  expect(expired.status, expired.text).toBe(409);
  expect(json(expired.text).code).toBe('HOLD_EXPIRED');
});
it('public hold never overrides an occupied slot, even under staff_override (S18-02b)', async () => {
  const startsAt = new Date(Date.parse(f.body.startsAt) + 96 * 3600000);
  const policy = (value: string) =>
    withTenant(f.tenant, (tx) =>
      tx.execute(
        sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('overlapPolicy', ${value}::text))`,
      ),
    );
  const holds = () =>
    withTenant(
      f.tenant,
      async (tx) => (await tx.execute(sql`SELECT id FROM appointment_holds`)).rows,
    );
  const token = await link();
  await policy('staff_override');
  try {
    // Deliberately bypass staff availability checks to model an occupied slot.
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
        VALUES (${uuid()},${f.tenant},${f.unassigned},${f.branch},${f.service},${f.actors.staff.userId},${f.resource},${startsAt},${new Date(startsAt.getTime() + 1800000)},${new Date(startsAt.getTime() + 2100000)},'confirmed','staff',${f.actors.owner.userId})`),
    );
    const before = await holds();
    const body = { serviceId: f.service, startsAt: startsAt.toISOString() };
    const plain = await post(token, 'hold', body);
    expect(plain.status, plain.text).toBe(409);
    expect(json(plain.text).code).toBe('SLOT_TAKEN');
    const flagged = await post(token, 'hold', {
      ...body,
      overrideOverlap: true,
      overrideReasonCode: 'customer_request',
    });
    expect(flagged.status, flagged.text).toBeGreaterThanOrEqual(400);
    expect(flagged.status).toBeLessThan(500);
    expect(await holds()).toEqual(before);
  } finally {
    await policy('block');
  }
});
it('rejects anonymous staff creation audit', () => {
  expect(() =>
    sanitizeAuditEntry({
      action: 'appointment.created',
      actor: { kind: 'anonymous' },
      objectId: uuid(),
      after: { source: 'staff' },
    }),
  ).toThrow();
});
it('rejects proposal links and preserves generic invalid/disabled responses', async () => {
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    startsAt: new Date(Date.parse(f.body.startsAt) + 14400000).toISOString(),
  });
  expect(created.status, created.text).toBe(200);
  const proposed = await f.call('owner', 'POST', `/appointments/${json(created.text).id}/propose`, {
    version: 1,
    startsAt: new Date(Date.parse(f.body.startsAt) + 18000000).toISOString(),
  });
  expect(proposed.status, proposed.text).toBe(200);
  const token = json(proposed.text).proposalLink as string;
  const invalid = await post('bad', 'hold', holdBody());
  const wrongPurpose = await post(token, 'hold', holdBody());
  expect(wrongPurpose.status, wrongPurpose.text).toBe(404);
  expect(wrongPurpose.text).toBe(invalid.text);
  for (const r of [invalid, wrongPurpose]) {
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
  }
});

// S18-03b: the public hold and the hold-to-request conversion obey the tenant start rule.
const HOURS = 3_600_000;
const holdAt = (hours: number, extraMs: number) => ({
  serviceId: f.service,
  startsAt: new Date(Date.parse(f.body.startsAt) + hours * HOURS + extraMs).toISOString(),
});
const holdCount = () =>
  withTenant(f.tenant, async (tx) =>
    Number(
      (await tx.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM appointment_holds`))
        .rows[0]!.n,
    ),
  );
it('S18-03b: public hold in step mode refuses an off-step start with 422 and no hold row', async () => {
  await setStartMode(f.tenant, 'step');
  const before = await holdCount();
  const reply = await post(await link(), 'hold', holdAt(240, 17 * 60_000));
  expect(reply.status, reply.text).toBe(422);
  expect(json(reply.text).code).toBe('START_NOT_ON_STEP');
  expect(await holdCount()).toBe(before);
});
it('S18-03b: public hold in exact mode accepts off-minute starts, refuses seconds, keeps SLOT_TAKEN for the past', async () => {
  await setStartMode(f.tenant, 'exact');
  try {
    const ok = await post(await link(), 'hold', holdAt(264, 17 * 60_000));
    expect(ok.status, ok.text).toBe(200);
    const sec = await post(await link(), 'hold', holdAt(288, 17 * 60_000 + 30_000));
    expect(sec.status, sec.text).toBe(422);
    expect(json(sec.text).code).toBe('START_NOT_ON_STEP');
    const past = new Date(Math.floor((Date.now() - 2 * HOURS) / 60_000) * 60_000).toISOString();
    const late = await post(await link(), 'hold', { serviceId: f.service, startsAt: past });
    expect(late.status, late.text).toBe(409);
    expect(json(late.text).code).toBe('SLOT_TAKEN');
  } finally {
    await setStartMode(f.tenant, 'step');
  }
});
it('S18-03b: converting an off-step hold after the mode flips to step is refused and the hold survives', async () => {
  await setStartMode(f.tenant, 'exact');
  try {
    const token = await link();
    const held = await post(token, 'hold', holdAt(312, 17 * 60_000));
    expect(held.status, held.text).toBe(200);
    await setStartMode(f.tenant, 'step');
    const refused = await post(token, 'requests', requestBody());
    expect(refused.status, refused.text).toBe(422);
    expect(json(refused.text).code).toBe('START_NOT_ON_STEP');
    const active = await withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute(
            sql`SELECT id FROM appointment_holds WHERE booking_link_id IS NOT NULL AND released_at IS NULL AND starts_at=${new Date(Date.parse(holdAt(312, 17 * 60_000).startsAt))}`,
          )
        ).rows,
    );
    expect(active).toHaveLength(1);
    await setStartMode(f.tenant, 'exact');
    const created = await post(token, 'requests', requestBody(), 'booking-key-retry-002');
    expect(created.status, created.text).toBe(201);
  } finally {
    await setStartMode(f.tenant, 'step');
  }
});
