import {
  localDateTimeToUtcMs,
  portalPublicBranchDetailSchema,
  portalPublicBranchListSchema,
  portalPublicServiceDetailSchema,
  portalPublicServiceListSchema,
  portalPublicSlotsSchema,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { documentOf } from '../../src/platform/openapi/document.js';
import type { Reply } from '../support/http.js';
import { portalWorld } from './portal.fixture.js';

let f: Awaited<ReturnType<typeof portalWorld>>;
let date: string;
let closure: string;
const svc2 = uuid();
const noPrice = uuid();
const read = (route: string, actor: 'owner' | 'ownerB' = 'owner') =>
  f.call(actor, 'GET', `/portal/public/${route}`, undefined, { authorization: '' });
const body = (reply: Reply) => {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.headers['referrer-policy']).toBe('no-referrer');
  return JSON.parse(reply.text) as unknown;
};
const update = async (patch: Record<string, unknown>, actor: 'owner' | 'ownerB' = 'owner') => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    ...patch,
  });
  expect(reply.status, reply.text).toBe(200);
};
const slotsPath = (branch: string, service: string, day = date) =>
  `slots?branch=${branch}&service=${service}&date=${day}`;
const empty = { slots: [], startMode: 'step', exactStartAllowed: false, slotStepMinutes: 15 };
const setStartMode = (tenant: string, mode: 'step' | 'exact') =>
  withTenant(tenant, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('startMode', ${mode}::text))`,
    ),
  );
const holds = () =>
  withTenant(
    f.ta,
    async (tx) =>
      (await tx.execute(sql`SELECT count(*)::int AS count FROM appointment_holds`)).rows[0]!.count,
  );

beforeAll(async () => {
  f = await portalWorld();
  await update({ enabled: true });
  await update({ enabled: true }, 'ownerB');
  for (const [path, payload] of [
    [
      `branches/${f.branchA}`,
      {
        version: 0,
        published: true,
        publicPhone: '+84909876543',
        zaloUrl: 'https://zalo.me/84909876543',
        sortOrder: 0,
      },
    ],
    [
      `services/${f.svc}`,
      { version: 0, published: true, publicDescription: 'Public care', sortOrder: 0 },
    ],
  ] as const) {
    const reply = await f.call('owner', 'PUT', `/portal-settings/${path}`, payload);
    expect(reply.status, reply.text).toBe(200);
  }
  await withTenant(f.ta, async (tx) => {
    const dates = (
      await tx.execute<{ date: string; closure: string }>(sql`SELECT
      to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 2, 'YYYY-MM-DD') AS date,
      to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 3, 'YYYY-MM-DD') AS closure`)
    ).rows[0]!;
    date = dates.date;
    closure = dates.closure;
    await tx.execute(
      sql`UPDATE branches SET phone_e164='+84901234567', address='Public address' WHERE id=${f.branchA}`,
    );
    await tx.execute(sql`UPDATE services SET price_vnd=150000, category='Care' WHERE id=${f.svc}`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes) VALUES
      (${svc2},${f.ta},'Disabled',30), (${noPrice},${f.ta},'No price',30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id,enabled,duration_minutes) VALUES
      (${f.ta},${f.branchA},${f.svc},true,45), (${f.ta},${f.branchA},${svc2},false,null),
      (${f.ta},${f.branchA},${f.svcArchived},true,null)`);
    await tx.execute(sql`INSERT INTO portal_services(tenant_id,service_id,published,updated_by) VALUES
      (${f.ta},${svc2},true,${f.actors.owner.userId}),
      (${f.ta},${f.svcArchived},true,${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,min_lead_minutes,max_advance_days,use_shifts)
      VALUES (${f.ta},${f.branchA},60,14,true)`);
    await tx.execute(sql`INSERT INTO branch_opening_hours(tenant_id,branch_id,weekday,opens_at,closes_at)
      SELECT ${f.ta},${f.branchA},n,'09:00','18:00' FROM generate_series(1,7) n`);
    await tx.execute(sql`INSERT INTO branch_closures(id,tenant_id,branch_id,closed_on,reason) VALUES
      (${uuid()},${f.ta},${f.branchA},${closure}::date,'LEAK-REASON'),
      (${uuid()},${f.ta},${f.branchA},(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date-1,'PAST-REASON'),
      (${uuid()},${f.ta},${f.branchA},(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date+31,'FUTURE-REASON')`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.ta},${f.branchA},${f.actors.tech.userId})`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${f.ta},${f.branchA},${f.actors.tech.userId},${f.svc})`);
    const start = localDateTimeToUtcMs(date, 540, 'Asia/Ho_Chi_Minh');
    await tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
      VALUES (${uuid()},${f.ta},${f.branchA},${f.actors.tech.userId},${date}::date,
        ${new Date(start)},${new Date(start + 8 * 3600000)},${f.actors.owner.userId},1)`);
  });
});
afterAll(async () => {
  await f?.close();
});

it('lists public branches with curated contacts and returns hours, date-only closures and enabled services', async () => {
  const branches = portalPublicBranchListSchema.parse(body(await read('branches')));
  expect(branches.branches).toEqual([
    {
      id: f.branchA,
      name: 'Branch A',
      address: 'Public address',
      publicPhoneE164: '+84909876543',
      zaloUrl: 'https://zalo.me/84909876543',
    },
  ]);
  const reply = await read(`branches/${f.branchA.toUpperCase()}`);
  const detail = portalPublicBranchDetailSchema.parse(body(reply));
  expect(detail.openingHours).toEqual(
    Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opensAt: '09:00', closesAt: '18:00' })),
  );
  expect(detail.closures).toEqual([{ date: closure }]);
  expect(detail.services).toEqual([
    { id: f.svc, name: 'Portal service', category: 'Care', durationMinutes: 45 },
  ]);
  for (const secret of ['phone_e164', '+84901234567', 'REASON', f.description])
    expect(reply.text).not.toContain(secret);
});

it('uses one NOT_FOUND body for unpublished, archived, malformed and foreign IDs', async () => {
  const cases: [string, 'owner' | 'ownerB'][] = [
    [`branches/${f.branchB}`, 'owner'],
    [`branches/${f.foreignBranch}`, 'owner'],
    ['branches/not-a-uuid', 'owner'],
    [`branches/${f.archivedBranch}`, 'owner'],
    [`branches/${f.branchA}`, 'ownerB'],
    [`services/${f.svc}`, 'ownerB'],
    [`services/${f.foreignService}`, 'owner'],
    [`services/${svc2}`, 'owner'],
    [`services/${f.svcArchived}`, 'owner'],
    ['services/not-a-uuid', 'owner'],
  ];
  const replies = await Promise.all(cases.map(([route, actor]) => read(route, actor)));
  for (const reply of replies) {
    expect(reply.status, reply.text).toBe(404);
    expect(JSON.parse(reply.text).code).toBe('NOT_FOUND');
  }
  expect(new Set(replies.map((r) => r.text)).size).toBe(1);
});

it('returns only published services and public descriptions, with prices gated and null prices omitted', async () => {
  const list = portalPublicServiceListSchema.parse(body(await read('services')));
  expect(list.services).toEqual([
    { id: f.svc, name: 'Portal service', category: 'Care', durationMinutes: 30 },
  ]);
  const detail = portalPublicServiceDetailSchema.parse(
    body(await read(`services/${f.svc.toUpperCase()}`)),
  );
  expect(detail).toMatchObject({
    publicDescription: 'Public care',
    branches: [{ id: f.branchA, name: 'Branch A' }],
  });
  expect(detail).not.toHaveProperty('description');
  expect(detail).not.toHaveProperty('referencePriceVnd');
  await update({ showPrices: true });
  try {
    expect(
      portalPublicServiceDetailSchema.parse(body(await read(`services/${f.svc}`)))
        .referencePriceVnd,
    ).toBe(150000);
    await withTenant(f.ta, async (tx) => {
      await tx.execute(
        sql`INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES (${f.ta},${f.branchA},${noPrice})`,
      );
      await tx.execute(
        sql`INSERT INTO portal_services(tenant_id,service_id,published,updated_by) VALUES (${f.ta},${noPrice},true,${f.actors.owner.userId})`,
      );
    });
    expect(
      portalPublicServiceDetailSchema.parse(body(await read(`services/${noPrice}`))),
    ).not.toHaveProperty('referencePriceVnd');
  } finally {
    await update({ showPrices: false });
  }
});

it('computes only slot times, ignores tenant and performer hints, and creates no holds', async () => {
  const before = await holds();
  const path = slotsPath(f.branchA, f.svc);
  const slots = portalPublicSlotsSchema.parse(body(await read(path)));
  expect(slots.slots.length).toBeGreaterThan(0);
  for (const slot of slots.slots) expect(Object.keys(slot).sort()).toEqual(['endsAt', 'startsAt']);
  expect(body(await read(`${path}&spaId=${f.tb}&performer=${f.actors.doctor.userId}`))).toEqual(
    slots,
  );
  expect(body(await read(slotsPath(f.branchA.toUpperCase(), f.svc.toUpperCase())))).toEqual(slots);
  expect(await holds()).toBe(before);
  expect(body(await read(slotsPath(f.branchA, f.svc, closure)))).toEqual(empty);
  expect(body(await read(slotsPath(f.branchA, f.svc, closure)))).not.toHaveProperty('reason');
});

it('returns only startMode, exactStartAllowed and slotStepMinutes beside the slots, isolated per tenant (S18-03c)', async () => {
  const path = slotsPath(f.branchA, f.svc);
  const top = (value: unknown) => Object.keys(value as object).sort();
  const keys = ['exactStartAllowed', 'slotStepMinutes', 'slots', 'startMode'];
  const stepBody = body(await read(path));
  expect(top(stepBody)).toEqual(keys);
  expect(stepBody).toMatchObject({ startMode: 'step', exactStartAllowed: false });
  expect(top(body(await read(slotsPath(f.branchA, f.svc, closure))))).toEqual(keys);
  try {
    await setStartMode(f.tb, 'exact');
    expect(body(await read(path))).toMatchObject({ startMode: 'step', exactStartAllowed: false });
    await setStartMode(f.ta, 'exact');
    expect(body(await read(path))).toMatchObject({
      startMode: 'exact',
      exactStartAllowed: true,
      slotStepMinutes: 15,
    });
    expect(body(await read(path)) as { slots: unknown }).toHaveProperty('slots');
  } finally {
    await setStartMode(f.ta, 'step');
    await setStartMode(f.tb, 'step');
  }
});

it('checks publication before date bounds and distinguishes bad dates from unavailable IDs', async () => {
  for (const [branch, service] of [
    [f.branchA, svc2],
    [f.branchB, f.svc],
    [f.branchA, uuid()],
    ['bad', f.svc],
    [f.branchA, 'bad'],
  ]) {
    const reply = await read(slotsPath(branch!, service!, '2099-01-01'));
    expect(reply.status, reply.text).toBe(404);
    expect(JSON.parse(reply.text).code).toBe('NOT_FOUND');
  }
  const bad = await read(slotsPath(f.branchA, f.svc, '2026-02-30'));
  expect(bad.status).toBe(400);
  expect(JSON.parse(bad.text).code).toBe('BAD_REQUEST');
  for (const day of ['2000-01-01', '2099-01-01'])
    expect(body(await read(slotsPath(f.branchA, f.svc, day)))).toEqual(empty);
  const foreign = await read(slotsPath(f.branchA, f.svc), 'ownerB');
  expect(foreign.status).toBe(404);
  expect(JSON.parse(foreign.text).code).toBe('NOT_FOUND');
});

it('enforces branch lead and advance bounds and shift availability on the next read', async () => {
  await withTenant(f.ta, (tx) =>
    tx.execute(sql`UPDATE branch_booking_settings
    SET min_lead_minutes=4320 WHERE branch_id=${f.branchA}`),
  );
  try {
    expect(body(await read(slotsPath(f.branchA, f.svc)))).toEqual(empty);
  } finally {
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`UPDATE branch_booking_settings
      SET min_lead_minutes=60 WHERE branch_id=${f.branchA}`),
    );
  }
  await withTenant(f.ta, (tx) =>
    tx.execute(sql`UPDATE branch_booking_settings
    SET max_advance_days=1 WHERE branch_id=${f.branchA}`),
  );
  try {
    expect(body(await read(slotsPath(f.branchA, f.svc)))).toEqual(empty);
  } finally {
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`UPDATE branch_booking_settings
      SET max_advance_days=14 WHERE branch_id=${f.branchA}`),
    );
  }
  await withTenant(f.ta, (tx) => tx.execute(sql`DELETE FROM shifts WHERE branch_id=${f.branchA}`));
  expect(body(await read(slotsPath(f.branchA, f.svc)))).toEqual(empty);
});

it('observes staff unpublication on the next request', async () => {
  const reply = await f.call('owner', 'PUT', `/portal-settings/services/${f.svc}`, {
    version: 1,
    published: false,
    sortOrder: 0,
  });
  expect(reply.status, reply.text).toBe(200);
  const hidden = await read(`services/${f.svc}`);
  expect(hidden.status).toBe(404);
  expect(JSON.parse(hidden.text).code).toBe('NOT_FOUND');
});

it('gates all five routes before validation using the phase-d constant unavailable body', async () => {
  await update({ enabled: false });
  const reference = await read('home');
  expect(reference.status).toBe(404);
  expect(JSON.parse(reference.text).code).toBe('PORTAL_UNAVAILABLE');
  for (const route of [
    'branches',
    'branches/not-a-uuid',
    'services',
    'services/not-a-uuid',
    'slots?date=bad',
  ]) {
    const reply = await read(route);
    expect(reply.status).toBe(404);
    expect(reply.text).toBe(reference.text);
  }
});

it('documents five anonymous operations with strict response schemas', () => {
  const doc = documentOf(f.app);
  for (const [path, operationId] of [
    ['/branches', 'portalPublicBranches'],
    ['/branches/{id}', 'portalPublicBranch'],
    ['/services', 'portalPublicServices'],
    ['/services/{id}', 'portalPublicService'],
    ['/slots', 'portalPublicSlots'],
  ]) {
    const op = doc.paths[`/portal/public${path}`]?.get;
    expect(op?.operationId).toBe(operationId);
    expect(op).toHaveProperty('x-route-access', 'public');
    expect(op?.security).toBeUndefined();
    expect(op?.responses['200']).toHaveProperty('content.application/json.schema');
  }
});
