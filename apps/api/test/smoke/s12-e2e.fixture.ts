// DEV/TEST ONLY: synthetic prerequisites for the S12 customer-app E2E; never logs anything.
import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { portalSettingsBodySchema } from '@spamkt/shared';

type Obj = Record<string, unknown>;
type Person = { userId: string; name: string; login: string; password: string };
type Request = (
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
  status?: number,
) => Promise<Obj>;

export async function s12E2eFixture<B extends object>(
  ctx: {
    tenantId: string;
    host: string;
    accountId: string;
    branchId: string;
    controlDir: string;
    other: { tenantId: string; host: string; owner: { login: string; password: string } };
  },
  request: Request,
  staff: (assignment: { branchId: string; roleId: string }, name: string) => Promise<Person>,
  base: B,
) {
  const list = (body: Obj) => (body.items as Obj[] | undefined) ?? [];
  const required = (value: unknown): string => {
    if (typeof value !== 'string' || !value) throw new Error('missing fixture prerequisite');
    return value;
  };
  const versionOf = (rows: unknown, key: string, id: string) => {
    const row = (Array.isArray(rows) ? (rows as Obj[]) : []).find((x) => x[key] === id);
    return typeof row?.version === 'number' ? row.version : 0;
  };
  const hex = randomBytes(3).toString('hex');

  // a. branch 1 exists already; branch 2 has no Zalo account.
  const first = list(await request('GET', '/branches'))[0];
  const branch1 = { id: required(first?.id), name: required(first?.name) };
  const created = await request('POST', '/branches', { name: `S12 branch 2 ${hex}` }, 201);
  const branch2 = { id: required(created.id), name: required(created.name) };

  // b. the service and a room at branch 2, with the same opening hours as S4.
  const serviceName = required((base as Obj).serviceName);
  const serviceId = required(
    list(await request('GET', '/services')).find((s) => s.name === serviceName)?.id,
  );
  await request('PUT', `/branches/${branch2.id}/services/${serviceId}`, { enabled: true });
  await request(
    'POST',
    `/branches/${branch2.id}/resources`,
    { name: `S12 room ${hex}`, kind: 'room' },
    201,
  );
  const booking = await request('GET', `/branches/${branch2.id}/booking-settings`);
  await request('PUT', `/branches/${branch2.id}/booking-settings`, {
    version: booking.version,
    minLeadMinutes: 0,
    maxAdvanceDays: 14,
    slotStepMinutes: 15,
    openingHours: Array.from({ length: 7 }, (_, index) => ({
      weekday: index + 1,
      opensAt: '08:00',
      closesAt: '20:00',
    })),
    closures: [],
  });

  // c. a technician at branch 2 only.
  const roleId = required(
    list(await request('GET', '/roles')).find((r) => r.systemKey === 'technician')?.id,
  );
  const ktv2 = await staff({ branchId: branch2.id, roleId }, `KTV2 ${hex}`);
  await request('PUT', `/branches/${branch2.id}/staff-skills/${ktv2.userId}`, {
    isDoctor: false,
    status: 'active',
    serviceIds: [serviceId],
  });

  // d. publish both branches and the service, then switch the portal on.
  let view = await request('GET', '/portal-settings');
  for (const [sortOrder, id] of [branch1.id, branch2.id].entries())
    view = await request('PUT', `/portal-settings/branches/${id}`, {
      version: versionOf(view.branches, 'branchId', id),
      published: true,
      publicPhone: null,
      zaloUrl: null,
      sortOrder,
    });
  await request('PUT', `/portal-settings/services/${serviceId}`, {
    version: versionOf(view.services, 'serviceId', serviceId),
    published: true,
    sortOrder: 0,
  });
  view = await request('GET', '/portal-settings');
  await request('PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled: true,
    senderChannelAccountId: ctx.accountId,
    termsVersion: 'draft-1',
  });

  // e. two customers the fake SDK can resolve by phone.
  const distinct = new Set<string>();
  const customer = () => {
    let phone: string;
    do phone = `0900${String(randomInt(0, 1_000_000)).padStart(6, '0')}`;
    while (distinct.has(phone));
    distinct.add(phone);
    return {
      phone,
      uid: `s12-${randomBytes(6).toString('hex')}`,
      globalId: `s12-${randomBytes(6).toString('hex')}`,
    };
  };
  const a = customer();
  const b = customer();
  const dir = join(ctx.controlDir, ctx.accountId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'lookups.json');
  const lookups = Object.fromEntries(
    [a, b].map((c) => [`84${c.phone.slice(1)}`, { uid: c.uid, globalId: c.globalId }]),
  );
  writeFileSync(`${file}.tmp`, JSON.stringify(lookups), { mode: 0o644 });
  renameSync(`${file}.tmp`, file);

  return {
    ...base,
    serviceId,
    branch1,
    branch2,
    ktv2,
    customers: { a: { phone: a.phone, uid: a.uid }, b: { phone: b.phone, uid: b.uid } },
    other: ctx.other,
  };
}
