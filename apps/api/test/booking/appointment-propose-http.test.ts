import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { APPOINTMENT_STATUSES } from '@spamkt/shared';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  fixture,
  json,
  withTenant,
  setStartMode,
  sql,
  uuid,
} from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
let id: string;
let conversation: string;
let bookingLink: string;
const next = () => new Date(Date.parse(f.body.startsAt) + 3600000).toISOString();
const propose = (
  actor: Parameters<typeof f.call>[0] = 'owner',
  body: unknown = { version: 1, startsAt: next() },
  target = id,
) => f.call(actor, 'POST', `/appointments/${target}/propose`, body);
beforeAll(async () => {
  f = await fixture();
  conversation = uuid();
  bookingLink = uuid();
  await withTenant(f.tenant, async (tx) => {
    const account = uuid();
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${conversation},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`);
    await tx.execute(sql`INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
      VALUES (${bookingLink},${f.tenant},${f.customer},${f.branch},${conversation},'booking',${randomBytes(32)},now()+interval '1 day',${f.actors.owner.userId})`);
  });
});
beforeEach(async () => {
  f.body.startsAt = new Date(Date.parse(f.body.startsAt) + 86400000).toISOString();
  const r = await f.call('owner', 'POST', '/appointments', f.body);
  expect(r.status, r.text).toBe(200);
  id = json(r.text).id as string;
});
afterAll(async () => {
  await f?.close();
});
const state = () =>
  withTenant(f.tenant, async (tx) => ({
    appointment: (
      await tx.execute(sql`SELECT status,version,proposed_starts_at,proposed_ends_at,proposed_expires_at,customer_not_notified
        FROM appointments WHERE id=${id}`)
    ).rows[0]!,
    holds: (await tx.execute(sql`SELECT * FROM appointment_holds WHERE appointment_id=${id}`)).rows,
    links: (await tx.execute(sql`SELECT * FROM booking_links WHERE appointment_id=${id}`)).rows,
    history: (
      await tx.execute(sql`SELECT from_status,to_status,reason FROM appointment_status_history
        WHERE appointment_id=${id} AND from_status IS NOT NULL`)
    ).rows,
    audit: (await tx.execute(sql`SELECT * FROM audit_logs WHERE object_id=${id}`)).rows,
    events: (
      await tx.execute(sql`SELECT event_type,payload FROM outbox_events
        WHERE payload->>'appointmentId'=${id}`)
    ).rows,
  }));
it('enforces four permission cases, tenant isolation and malformed ids before writes', async () => {
  const before = await state();
  for (const [actor, status] of [
    ['sale', 403],
    ['manager', 404],
    ['foreign', 404],
  ] as const)
    expect((await propose(actor)).status).toBe(status);
  for (const target of [f.foreignAppointment, 'malformed', uuid()])
    expect((await propose('owner', undefined, target)).status).toBe(404);
  expect(await state()).toEqual(before);
  expect((await propose()).status).toBe(200);
});
it.each(APPOINTMENT_STATUSES)(
  'propose from %s follows the exact transition table',
  async (status) => {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`UPDATE appointments SET status=${status},proposed_starts_at=starts_at,
        proposed_ends_at=ends_at,proposed_expires_at=starts_at WHERE id=${id}`);
    });
    const before = await state();
    const r = await propose();
    expect(r.status, r.text).toBe(status === 'pending' ? 200 : 409);
    if (status !== 'pending') {
      expect(json(r.text).code).toBe('INVALID_TRANSITION');
      expect(await state()).toEqual(before);
    }
  },
);
it.each(['24h', 'start'])(
  'creates a %s capped hold and digest-only link without revoking booking links or leaking tokens',
  async (cap) => {
    const soon = new Date();
    soon.setUTCHours(5, 0, 0, 0);
    if (soon.getTime() <= Date.now()) soon.setUTCDate(soon.getUTCDate() + 1);
    const startsAt = cap === 'start' ? soon.toISOString() : next();
    const r = await propose('owner', { version: 1, startsAt });
    expect(r.status, r.text).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const token = json(r.text).proposalLink as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.text.split(token)).toHaveLength(2);
    const s = await state();
    expect(s.appointment).toMatchObject({
      status: 'proposed',
      version: 2,
      customer_not_notified: false,
    });
    expect(s.holds).toHaveLength(1);
    expect(s.links).toHaveLength(1);
    const hold = s.holds[0]!;
    const link = s.links[0]!;
    expect(hold).toMatchObject({
      kind: 'proposal',
      appointment_id: id,
      performer_user_id: f.actors.staff.userId,
      resource_id: f.resource,
    });
    expect(new Date(hold.starts_at as Date).toISOString()).toBe(startsAt);
    expect(new Date(hold.ends_at as Date).getTime() - Date.parse(startsAt)).toBe(1800000);
    expect(new Date(hold.blocked_until as Date).getTime() - Date.parse(startsAt)).toBe(2100000);
    expect(new Date(hold.expires_at as Date).getTime()).toBe(
      Math.min(new Date(hold.created_at as Date).getTime() + 86400000, Date.parse(startsAt)),
    );
    expect(link).toMatchObject({
      purpose: 'proposal',
      appointment_id: id,
      conversation_id: conversation,
      expires_at: hold.expires_at,
    });
    expect(link.token_digest).toEqual(
      createHash('sha256').update(Buffer.from(token, 'base64url')).digest(),
    );
    expect(s.appointment.proposed_expires_at).toEqual(hold.expires_at);
    expect(s.appointment.proposed_starts_at).toEqual(hold.starts_at);
    expect(s.appointment.proposed_ends_at).toEqual(hold.ends_at);
    expect(s.history).toEqual([{ from_status: 'pending', to_status: 'proposed', reason: null }]);
    expect(s.events.filter((e) => e.event_type === 'appointment.proposed')).toEqual([
      { event_type: 'appointment.proposed', payload: { appointmentId: id } },
    ]);
    const privateSinks = JSON.stringify({
      audit: s.audit,
      events: s.events,
      history: s.history,
    });
    expect(privateSinks + f.logs.join('')).not.toContain(token);
    const old = await withTenant(
      f.tenant,
      async (tx) =>
        (await tx.execute(sql`SELECT revoked_at FROM booking_links WHERE id=${bookingLink}`)).rows,
    );
    expect(old).toEqual([{ revoked_at: null }]);
  },
);
it('rejects a taken proposed frame with no partial writes', async () => {
  expect(
    (await f.call('owner', 'POST', '/appointments', { ...f.body, startsAt: next() })).status,
  ).toBe(200);
  const before = await state();
  const r = await propose();
  expect(r.status, r.text).toBe(409);
  expect(json(r.text).code).toBe('SLOT_TAKEN');
  expect(await state()).toEqual(before);
});
it('releases the old slot and holds the proposed slot against another customer', async () => {
  expect((await propose()).status).toBe(200);
  const old = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    customerId: f.unassigned,
  });
  expect(old.status, old.text).toBe(200);
  const held = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    customerId: f.unassigned,
    startsAt: next(),
  });
  expect(held.status, held.text).toBe(409);
  expect(json(held.text).code).toBe('SLOT_TAKEN');
});
it('creates no link when no customer 1-1 conversation exists at this branch', async () => {
  const r = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    customerId: f.unassigned,
    startsAt: next(),
  });
  expect(r.status, r.text).toBe(200);
  id = json(r.text).id as string;
  const reply = await propose('owner', {
    version: 1,
    startsAt: new Date(Date.parse(next()) + 3600000).toISOString(),
  });
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).proposalLink).toBeNull();
  const s = await state();
  expect(s.links).toHaveLength(0);
  expect(s.holds).toHaveLength(1);
  expect(s.appointment.customer_not_notified).toBe(true);
});
it('does not link through a removed channel account', async () => {
  const account = uuid();
  const customer = uuid();
  const convo = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,source,full_name)
      VALUES (${customer},${f.tenant},'manual','Removed account customer')`);
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${convo},${f.tenant},${account},${f.branch},'user',${customer},${customer},'new',now(),now())`);
  });
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE channel_accounts SET lifecycle='removed',desired_state='stopped',removed_at=now()
      WHERE id=${account}`);
  });
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    customerId: customer,
    startsAt: next(),
  });
  expect(created.status, created.text).toBe(200);
  id = json(created.text).id as string;
  const reply = await propose('owner', {
    version: 1,
    startsAt: new Date(Date.parse(next()) + 3600000).toISOString(),
  });
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).proposalLink).toBeNull();
  const s = await state();
  expect(s.appointment.customer_not_notified).toBe(true);
  expect(s.links).toHaveLength(0);
});
it('does not link through a one-to-one conversation on another branch', async () => {
  const account = uuid();
  const convo = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.other},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${convo},${f.tenant},${account},${f.other},'user',${f.unassigned},${f.unassigned},'new',now(),now())`);
  });
  const created = await f.call('owner', 'POST', '/appointments', {
    ...f.body,
    customerId: f.unassigned,
    startsAt: next(),
  });
  expect(created.status, created.text).toBe(200);
  id = json(created.text).id as string;
  const reply = await propose('owner', {
    version: 1,
    startsAt: new Date(Date.parse(next()) + 3600000).toISOString(),
  });
  expect(reply.status, reply.text).toBe(200);
  expect(json(reply.text).proposalLink).toBeNull();
  const s = await state();
  expect(s.appointment.customer_not_notified).toBe(true);
  expect(s.links).toHaveLength(0);
});
it.each(['same', 'past', 'unknown', 'invalid', 'version'])(
  'rejects %s input without writes',
  async (kind) => {
    const before = await state();
    const times = {
      same: f.body.startsAt,
      past: '2020-01-01T00:00:00Z',
      invalid: 'bad',
    };
    const startsAt = times[kind as keyof typeof times] ?? next();
    const r = await propose('owner', {
      version: kind === 'version' ? 2 : 1,
      startsAt,
      ...(kind === 'unknown' ? { status: 'confirmed' } : {}),
    });
    expect(r.status, r.text).toBe(kind === 'version' ? 409 : 422);
    expect(await state()).toEqual(before);
  },
);
it('rolls back proposal fields, hold and link when transition audit fails', async () => {
  const before = await state();
  const spy = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('INJECTED'));
  try {
    expect((await propose()).status).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(await state()).toEqual(before);
});

// S18-03b: a proposed start obeys the tenant start rule.
it('S18-03b: refuses an off-step or seconds proposal in step mode, without writes', async () => {
  await setStartMode(f.tenant, 'step');
  for (const extra of [17 * 60_000, 17 * 60_000 + 30_000]) {
    const before = await state();
    const startsAt = new Date(Date.parse(next()) + extra).toISOString();
    const r = await propose('owner', { version: 1, startsAt });
    expect(r.status, r.text).toBe(422);
    expect(json(r.text).code).toBe('START_NOT_ON_STEP');
    expect(await state()).toEqual(before);
  }
});
it('S18-03b: exact mode accepts an off-minute proposal but still refuses seconds', async () => {
  await setStartMode(f.tenant, 'exact');
  try {
    const sec = new Date(Date.parse(next()) + 17 * 60_000 + 30_000).toISOString();
    const refused = await propose('owner', { version: 1, startsAt: sec });
    expect(refused.status, refused.text).toBe(422);
    expect(json(refused.text).code).toBe('START_NOT_ON_STEP');
    const off = new Date(Date.parse(next()) + 17 * 60_000).toISOString();
    const ok = await propose('owner', { version: 1, startsAt: off });
    expect(ok.status, ok.text).toBe(200);
  } finally {
    await setStartMode(f.tenant, 'step');
  }
});
