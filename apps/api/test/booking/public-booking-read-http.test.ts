import { createHash, randomBytes } from 'node:crypto';
import { IncomingMessage } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createLogger } from '@spamkt/logger';
import {
  problemSchema,
  publicBookingViewSchema,
  publicSlotsResponseSchema,
  localDateTimeToUtcMs,
  utcMsToLocal,
} from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { ConfiguredTenantResolver } from '../../src/platform/tenant/tenant.js';
import { documentOf } from '../../src/platform/openapi/document.js';
import { asOwnerTenant, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { config } from '../support/session-http.js';
import { send, type Reply } from '../support/http.js';
import {
  fixture,
  json,
  setStartMode,
  withTenant,
  sql,
  uuid,
} from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let port: number;
let conversation: string;
let booking: string;
let proposal: string;
let appointment: string;
let nullPriceService: string;
const phone = '+84901234123';
const meta = { startMode: 'step', exactStartAllowed: false, slotStepMinutes: 15 };
const emptyText = JSON.stringify({ slots: [], ...meta });
const digest = (token: string) =>
  createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
const read = (token: string, suffix = '', foreign = false) =>
  send(
    port,
    'GET',
    `${foreign ? 'foreign' : 'write'}.spa.localhost`,
    `/public/booking/${token}${suffix}`,
  );
const enabled = (value: boolean) =>
  withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings,'{booking}',
    ${JSON.stringify({ publicEnabled: value, consentTextVersion: 'v1' })}::jsonb)`),
  );
async function link(
  options: { customer?: string; proposal?: boolean; expired?: boolean; revoked?: boolean } = {},
) {
  const token = randomBytes(32).toString('base64url');
  // The owner fixture can backdate both timestamps without violating the expiry-window CHECK.
  await asOwnerTenant(f.tenant, (c) =>
    c.query(
      `INSERT INTO booking_links
    (id,tenant_id,customer_id,branch_id,conversation_id,purpose,appointment_id,token_digest,
     created_at,expires_at,revoked_at,created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()-interval '2 hours',
      now()+CASE WHEN $9 THEN interval '-1 hour' ELSE interval '1 hour' END,
      CASE WHEN $10 THEN now() ELSE NULL END,$11)`,
      [
        uuid(),
        f.tenant,
        options.customer ?? f.customer,
        f.branch,
        conversation,
        options.proposal ? 'proposal' : 'booking',
        options.proposal ? appointment : null,
        digest(token),
        options.expired ?? false,
        options.revoked ?? false,
        f.actors.owner.userId,
      ],
    ),
  );
  return token;
}
function headers(r: Reply) {
  expect(r.headers['cache-control']).toBe('no-store');
  expect(r.headers['referrer-policy']).toBe('no-referrer');
}
function problem(r: Reply, status: number, code: string) {
  expect(r.status, r.text).toBe(status);
  expect(r.headers['content-type']).toContain('application/problem+json');
  expect(problemSchema.parse(json(r.text))).toMatchObject({ status, code });
  headers(r);
}
type Allowed = { [key: string]: Allowed | null };
function allow(value: unknown, keys: Allowed) {
  if (Array.isArray(value)) return value.forEach((v) => allow(v, keys));
  expect(value).toBeTypeOf('object');
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    expect(Object.hasOwn(keys, key), `unexpected key ${key}`).toBe(true);
    if (keys[key] !== null) allow(child, keys[key]!);
  }
}
const common = {
  tenant: { name: null, logoUrl: null },
  branch: { name: null, phone: null, openingHoursToday: { opensAt: null, closesAt: null } },
};
beforeAll(async () => {
  f = await fixture();
  port = (f.app.getHttpServer().address() as AddressInfo).port;
  conversation = uuid();
  nullPriceService = uuid();
  await withTenant(f.tenant, async (tx) => {
    const account = uuid();
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${conversation},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`);
    await tx.execute(sql`INSERT INTO customer_identities(id,tenant_id,customer_id,kind,value,value_bidx)
      VALUES (${uuid()},${f.tenant},${f.customer},'phone',${phone},${randomBytes(32)})`);
    await tx.execute(
      sql`UPDATE customers SET display_name=${'Khách ' + phone} WHERE id=${f.customer}`,
    );
    await tx.execute(sql`UPDATE services SET price_vnd=350000 WHERE id=${f.service}`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${nullPriceService},${f.tenant},'No price',45)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id,duration_minutes)
      VALUES (${f.tenant},${f.branch},${nullPriceService},40)`);
  });
  await enabled(true);
  const created = await f.call('owner', 'POST', '/appointments', f.body);
  expect(created.status, created.text).toBe(200);
  appointment = json(created.text).id as string;
  const proposed = await f.call('owner', 'POST', `/appointments/${appointment}/propose`, {
    version: 1,
    startsAt: new Date(Date.parse(f.body.startsAt) + 3600000).toISOString(),
  });
  expect(proposed.status, proposed.text).toBe(200);
  proposal = json(proposed.text).proposalLink as string;
  booking = await link();
});
afterAll(async () => {
  await f?.close();
});

it('returns byte-identical 404 problems for every unusable token on both routes', async () => {
  const merged = uuid();
  await asOwnerTenant(f.tenant, (c) =>
    c.query(
      `INSERT INTO customers
    (id,tenant_id,source,merged_into_id,merged_at)
    VALUES ($1,$2,'manual',$3,now())`,
      [merged, f.tenant, f.customer],
    ),
  );
  const tokens = [
    'bad',
    randomBytes(32).toString('base64url'),
    await link({ expired: true }),
    await link({ revoked: true }),
    await link({ customer: merged }),
    await link({ proposal: true, expired: true }),
  ];
  const suffix = `/slots?service=${f.service}&date=${f.body.startsAt.slice(0, 10)}`;
  const reference = await read('bad');
  problem(reference, 404, 'BOOKING_LINK_INVALID');
  for (const token of tokens)
    for (const path of ['', suffix]) {
      const r = await read(token, path);
      problem(r, 404, 'BOOKING_LINK_INVALID');
      expect(r.text).toBe(reference.text);
    }
  for (const path of ['', suffix]) {
    const foreign = await read(booking, path, true);
    problem(foreign, 404, 'BOOKING_LINK_INVALID');
    expect(foreign.text).toBe(reference.text);
  }
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`UPDATE appointments SET status='confirmed' WHERE id=${appointment}`),
  );
  try {
    const r = await read(proposal);
    problem(r, 404, 'BOOKING_LINK_INVALID');
    expect(r.text).toBe(reference.text);
  } finally {
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`UPDATE appointments SET status='proposed' WHERE id=${appointment}`),
    );
  }
});
it('returns only recursive allowlisted fields for booking and proposal and omits null prices', async () => {
  for (const token of [booking, proposal]) {
    const r = await read(token);
    expect(r.status, r.text).toBe(200);
    headers(r);
    const body = publicBookingViewSchema.parse(json(r.text));
    if (body.kind === 'booking') {
      allow(body, {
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
      });
      expect(body.services.find((s) => s.id === f.service)).toMatchObject({
        referencePriceVnd: 350000,
      });
      expect(body.services.find((s) => s.id === nullPriceService)).toEqual({
        id: nullPriceService,
        name: 'No price',
        durationMinutes: 40,
        requiresDoctor: false,
      });
      expect(body.customer.phoneMasked).toBe('09xx xxx 123');
      expect(body.performers).toEqual([{ id: f.actors.staff.userId, displayName: 'Staff' }]);
      expect(body.consent).toEqual({
        version: 'v1',
        text: 'Tôi đồng ý cung cấp thông tin để Spa test liên hệ xác nhận lịch',
      });
    } else {
      allow(body, {
        ...common,
        kind: null,
        service: { name: null, durationMinutes: null },
        originalStartsAt: null,
        proposedStartsAt: null,
        confirmBefore: null,
      });
      const expires = await withTenant(
        f.tenant,
        async (tx) =>
          (
            await tx.execute(
              sql`SELECT expires_at FROM booking_links WHERE token_digest=${digest(proposal)}`,
            )
          ).rows[0]!.expires_at,
      );
      expect(body.confirmBefore).toBe(new Date(expires as Date).toISOString());
    }
    for (const secret of [phone, phone.slice(3), f.customer, conversation])
      expect(r.text).not.toContain(secret);
  }
});
it('uses the link branch, validates strict query keys and returns only public slot fields', async () => {
  const suffix = `/slots?service=${f.service}&date=${f.body.startsAt.slice(0, 10)}`;
  expect((await read(booking, `${suffix}&branch=${f.other}`)).status).toBe(400);
  expect((await read(booking, `/slots?service=${f.service}&date=2026-02-30`)).status).toBe(400);
  const r = await read(booking, `${suffix}&performer=${f.actors.staff.userId}`);
  expect(r.status, r.text).toBe(200);
  headers(r);
  const body = publicSlotsResponseSchema.parse(json(r.text));
  expect(body.slots.length).toBeGreaterThan(0);
  allow(body, {
    slots: { startsAt: null, endsAt: null },
    startMode: null,
    exactStartAllowed: null,
    slotStepMinutes: null,
  });
  expect(body.slots.some((s) => s.startsAt === f.body.startsAt)).toBe(true);
  expect((await read(booking, `${suffix}&performer=${f.actors.manager.userId}`)).text).toBe(
    emptyText,
  );
  for (const date of ['2000-01-01', '2099-01-01']) {
    expect((await read(booking, `/slots?service=${f.service}&date=${date}`)).text).toBe(emptyText);
  }
  expect((await read(proposal, suffix)).status).toBe(404);
});
it('returns startMode, exactStartAllowed and slotStepMinutes with the slots and on early returns (S18-03c)', async () => {
  const date = f.body.startsAt.slice(0, 10);
  const path = `/slots?service=${f.service}&date=${date}`;
  const read200 = async (suffix: string) => {
    const r = await read(booking, suffix);
    expect(r.status, r.text).toBe(200);
    return publicSlotsResponseSchema.parse(json(r.text));
  };
  try {
    const stepBody = await read200(path);
    expect(stepBody).toMatchObject({ startMode: 'step', exactStartAllowed: false });
    expect(stepBody.slotStepMinutes).toBe(15);
    expect(stepBody.slots.length).toBeGreaterThan(0);

    await setStartMode(f.tenant, 'exact');
    const exactBody = await read200(path);
    expect(exactBody).toMatchObject({
      startMode: 'exact',
      exactStartAllowed: true,
      slotStepMinutes: 15,
    });
    // Exact mode never lists the 1,440 minute marks: the slots stay on the branch step.
    expect(exactBody.slots).toEqual(stepBody.slots);

    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`UPDATE branch_booking_settings SET slot_step_minutes=30
        WHERE branch_id=${f.branch}`),
    );
    expect(await read200(path)).toMatchObject({
      startMode: 'exact',
      exactStartAllowed: true,
      slotStepMinutes: 30,
    });
    // The early return (date outside the booking window) carries all three fields too.
    const early = await read200(`/slots?service=${f.service}&date=2000-01-01`);
    expect(early).toEqual({
      slots: [],
      startMode: 'exact',
      exactStartAllowed: true,
      slotStepMinutes: 30,
    });
  } finally {
    await setStartMode(f.tenant, 'step');
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`UPDATE branch_booking_settings SET slot_step_minutes=15
        WHERE branch_id=${f.branch}`),
    );
  }
});
it('publishes only slot times with shifts enabled and conceals out-of-shift performers', async () => {
  const date = f.body.startsAt.slice(0, 10);
  const start = localDateTimeToUtcMs(date, 540, 'Asia/Ho_Chi_Minh');
  const shiftId = uuid();
  const busyId = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`UPDATE branch_booking_settings SET use_shifts=true WHERE branch_id=${f.branch}`,
    );
    await tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
      VALUES (${shiftId},${f.tenant},${f.branch},${f.actors.staff.userId},${date}::date,
        ${new Date(start)},${new Date(start + 3600000)},${f.actors.owner.userId},1)`);
  });
  try {
    const suffix = `/slots?service=${f.service}&date=${date}&performer=${f.actors.staff.userId}`;
    const r = await read(booking, suffix);
    expect(r.status, r.text).toBe(200);
    headers(r);
    const raw = json(r.text) as { slots: { startsAt: string; endsAt: string }[] };
    expect(raw.slots.length).toBeGreaterThan(0);
    for (const slot of raw.slots) {
      expect(Object.keys(slot).sort()).toEqual(['endsAt', 'startsAt']);
      expect(Date.parse(slot.startsAt)).toBeGreaterThanOrEqual(start);
      expect(Date.parse(slot.endsAt) + 5 * 60000).toBeLessThanOrEqual(start + 3600000);
    }
    for (const secret of ['shift', 'timeOff', 'reason', f.actors.staff.userId])
      expect(r.text).not.toContain(secret);
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`INSERT INTO appointments(id,tenant_id,
      customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,
      blocked_until,status,source,created_by)
      VALUES (${busyId},${f.tenant},${f.customer},${f.branch},${f.service},${f.actors.staff.userId},
        ${f.resource},${new Date(start)},${new Date(start + 1800000)},${new Date(start + 2100000)},
        'confirmed','staff',${f.actors.owner.userId})`),
    );
    const busy = await read(booking, suffix);
    expect(busy.status, busy.text).toBe(200);
    expect(json(busy.text)).toEqual({ slots: [], ...meta });
    await withTenant(f.tenant, (tx) => tx.execute(sql`DELETE FROM shifts WHERE id=${shiftId}`));
    const outside = await read(booking, suffix);
    expect(outside.status, outside.text).toBe(200);
    expect(json(outside.text)).toEqual({ slots: [], ...meta });
    expect(outside.text).toBe(busy.text);
    expect(json(outside.text)).not.toHaveProperty('reason');
    expect(json(outside.text)).not.toHaveProperty('performers');
  } finally {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`DELETE FROM shifts WHERE id=${shiftId}`);
      await tx.execute(sql`UPDATE appointments SET status='cancelled' WHERE id=${busyId}`);
      await tx.execute(
        sql`UPDATE branch_booking_settings SET use_shifts=false WHERE branch_id=${f.branch}`,
      );
    });
  }
});
it('staff availability ignores the branch lead time while public slots enforce it', async () => {
  try {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE branch_booking_settings SET min_lead_minutes=120 WHERE branch_id=${f.branch}`,
      );
      await tx.execute(
        sql`UPDATE services SET duration_minutes=5,cleanup_minutes=0 WHERE id=${f.service}`,
      );
      await tx.execute(
        sql`UPDATE branch_opening_hours SET closes_at='23:59' WHERE branch_id=${f.branch}`,
      );
    });
    const clock = await withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute<{ now: number; step: number }>(sql`SELECT
        (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now,
        slot_step_minutes AS step FROM branch_booking_settings WHERE branch_id=${f.branch}`)
        ).rows[0]!,
    );
    const stepMs = clock.step * 60_000;
    const startsAt = Math.ceil((clock.now + 30 * 60_000) / stepMs) * stepMs;
    const date = utcMsToLocal(startsAt).date;
    const staff = await f.call(
      'owner',
      'GET',
      `/appointments/availability?branchId=${f.branch}&serviceId=${f.service}&date=${date}&performerUserId=${f.actors.staff.userId}`,
      undefined,
    );
    expect(staff.status, staff.text).toBe(200);
    const staffSlots = json(staff.text).slots as {
      startsAt: string;
      free: boolean;
      performers: { userId: string; free: boolean }[];
    }[];
    expect(staffSlots.find((slot) => Date.parse(slot.startsAt) === startsAt)).toMatchObject({
      free: true,
      performers: [{ userId: f.actors.staff.userId, free: true }],
    });
    const publicResponse = await read(booking, `/slots?service=${f.service}&date=${date}`);
    expect(publicResponse.status, publicResponse.text).toBe(200);
    const publicSlots = publicSlotsResponseSchema.parse(json(publicResponse.text));
    expect(publicSlots.slots.some((slot) => Date.parse(slot.startsAt) === startsAt)).toBe(false);
  } finally {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE branch_booking_settings SET min_lead_minutes=0 WHERE branch_id=${f.branch}`,
      );
      await tx.execute(
        sql`UPDATE services SET duration_minutes=30,cleanup_minutes=5 WHERE id=${f.service}`,
      );
      await tx.execute(
        sql`UPDATE branch_opening_hours SET closes_at='23:00' WHERE branch_id=${f.branch}`,
      );
    });
  }
});
it('shares one disabled body between booking routes while proposals remain readable', async () => {
  await enabled(false);
  try {
    const a = await read(booking);
    const b = await read(booking, `/slots?service=${f.service}&date=2099-01-01`);
    for (const r of [a, b]) problem(r, 403, 'BOOKING_DISABLED');
    expect(a.text).toBe(b.text);
    expect((await read(proposal)).status).toBe(200);
    problem(await read('bad'), 404, 'BOOKING_LINK_INVALID');
  } finally {
    await enabled(true);
  }
});
it('omits the customer phone key when no phone identity exists', async () => {
  const token = await link({ customer: f.unassigned });
  const r = await read(token);
  expect(r.status, r.text).toBe(200);
  expect(json(r.text).customer).toEqual({ displayName: 'Private other' });
});
it('omits disabled branch services and enforces the branch minimum and maximum dates', async () => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE branch_services SET enabled=false
      WHERE branch_id=${f.branch} AND service_id=${nullPriceService}`);
    await tx.execute(sql`UPDATE branch_booking_settings SET min_lead_minutes=2880,max_advance_days=5
      WHERE branch_id=${f.branch}`);
  });
  try {
    const r = await read(booking);
    expect(r.status, r.text).toBe(200);
    const body = publicBookingViewSchema.parse(json(r.text));
    expect(body.kind).toBe('booking');
    if (body.kind !== 'booking') throw new Error('Expected booking view');
    expect(body.services.map((s) => s.id)).not.toContain(nullPriceService);
    const dates = await withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute<{
            today: string;
            min: string;
            max: string;
          }>(sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh','YYYY-MM-DD') AS today,
      to_char((clock_timestamp()+interval '2 days') AT TIME ZONE 'Asia/Ho_Chi_Minh','YYYY-MM-DD') AS min,
      to_char((clock_timestamp()+interval '5 days') AT TIME ZONE 'Asia/Ho_Chi_Minh','YYYY-MM-DD') AS max`)
        ).rows[0]!,
    );
    expect(body.booking).toEqual({ minDate: dates.min, maxDate: dates.max });
    const slots = await read(booking, `/slots?service=${f.service}&date=${dates.today}`);
    expect(slots.status, slots.text).toBe(200);
    expect(slots.text).toBe(emptyText);
    const afterMax = new Date(Date.parse(dates.max) + 86400000).toISOString().slice(0, 10);
    expect((await read(booking, `/slots?service=${f.service}&date=${afterMax}`)).text).toBe(
      emptyText,
    );
  } finally {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`UPDATE branch_services SET enabled=true
        WHERE branch_id=${f.branch} AND service_id=${nullPriceService}`);
      await tx.execute(sql`UPDATE branch_booking_settings SET min_lead_minutes=0,max_advance_days=90
        WHERE branch_id=${f.branch}`);
    });
  }
});
it.each(['multi_tenant', 'single_tenant'] as const)(
  'resolves suspended tenants through the real %s resolver and refuses both link kinds',
  async (mode) => {
    const host = `public-${f.tenant}.spa.localhost`;
    await asOwnerTenant(f.tenant, (c) =>
      c.query(
        `INSERT INTO tenant_domains(id,hostname,tenant_id)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [uuid(), host, f.tenant],
      ),
    );
    const cfg = {
      ...config,
      tenancy: mode === 'multi_tenant' ? { mode } : { mode, tenantId: f.tenant },
    };
    const app = await createApp(cfg, createLogger('warn', { write: () => undefined }));
    await app.listen(0, '127.0.0.1');
    const p = (app.getHttpServer().address() as AddressInfo).port;
    const get = (token: string) => send(p, 'GET', host, `/public/booking/${token}`);
    try {
      expect((await get(booking)).status).toBe(200); // Warm directory / verify single tenant.
      await enabled(false);
      const disabled = await get(booking);
      await enabled(true);
      await setTenantStatus(f.tenant, 'suspended');
      const reference = await get(booking);
      expect(reference.text).toBe(disabled.text);
      for (const token of [booking, proposal, 'bad']) {
        const r = await get(token);
        problem(r, 403, 'BOOKING_DISABLED');
        expect(r.text).toBe(reference.text);
      }
      problem(
        await send(
          p,
          'GET',
          host,
          `/public/booking/${booking}/slots?service=${f.service}&date=2099-01-01`,
        ),
        403,
        'BOOKING_DISABLED',
      );
      // Cold directory (or single-tenant bootstrap) must resolve suspended tenants too.
      const cold = new ConfiguredTenantResolver(cfg);
      const socket = new Socket();
      const req = new IncomingMessage(socket);
      req.headers.host = host;
      req.rawHeaders = ['Host', host];
      Object.defineProperty(req, 'headersDistinct', { value: { host: [host] } });
      try {
        await cold.onApplicationBootstrap();
        expect(await cold.resolve(req)).toBe(f.tenant);
      } finally {
        socket.destroy();
        cold.onApplicationShutdown();
      }
    } finally {
      await setTenantStatus(f.tenant, 'active');
      await app.close();
    }
  },
);
it('documents both operations as public with response schemas', () => {
  const doc = documentOf(f.app);
  for (const [path, id] of [
    ['/public/booking/{token}', 'publicBookingView'],
    ['/public/booking/{token}/slots', 'publicBookingSlots'],
  ]) {
    const op = doc.paths[path!]?.get;
    expect(op?.operationId).toBe(id);
    expect(op).toHaveProperty('x-route-access', 'public');
    expect(op?.security).toBeUndefined();
    expect(op?.responses['200']).toHaveProperty('content.application/json.schema');
  }
});
