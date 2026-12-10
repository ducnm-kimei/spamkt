import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { send } from '../support/http.js';
import { fixture, json, withTenant, sql, uuid } from './appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let port: number;
let conversation: string;
let sampleA: string;
let sampleB: string;
let sampleC: string;
const digest = (t: string) => createHash('sha256').update(Buffer.from(t, 'base64url')).digest();
async function link() {
  const token = randomBytes(32).toString('base64url');
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO booking_links
    (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
    VALUES (${uuid()},${f.tenant},${f.customer},${f.branch},${conversation},'booking',${digest(token)},now()+interval '1 day',${f.actors.owner.userId})`),
  );
  return token;
}
const host = (foreign: boolean) => `${foreign ? 'foreign' : 'write'}.spa.localhost`;
const get = (token: string, suffix = '', foreign = false) =>
  send(port, 'GET', host(foreign), `/public/booking/${token}${suffix}`);
const post = (token: string, route: string, body: unknown, key = 'booking-key-001') =>
  send(port, 'POST', host(false), `/public/booking/${token}/${route}`, {
    body: JSON.stringify(body),
    headers: { 'idempotency-key': key },
  });
type View = {
  services: { id: string; name: string; durationMinutes: number }[];
  performers: { id: string }[];
};
const view = async (): Promise<View> => {
  const r = await get(await link());
  expect(r.status, r.text).toBe(200);
  return json(r.text) as View;
};
const ids = (v: View) => v.services.map((s) => s.id);
const day = () => f.body.startsAt.slice(0, 10);
const setBranchService = (id: string, body: unknown) =>
  f.call('owner', 'PUT', `/branches/${f.branch}/services/${id}`, body);
const holdCount = async (token: string) =>
  withTenant(f.tenant, async (tx) => {
    const rows = (
      await tx.execute(
        sql`SELECT count(*)::int AS n FROM appointment_holds h JOIN booking_links l ON l.id=h.booking_link_id
          WHERE l.token_digest=${digest(token)}`,
      )
    ).rows as { n: number }[];
    return rows[0]!.n;
  });
const appointmentCount = async (token: string) =>
  withTenant(f.tenant, async (tx) => {
    const rows = (
      await tx.execute(
        sql`SELECT count(*)::int AS n FROM appointments a JOIN booking_links l ON l.id=a.booking_link_id
          WHERE l.token_digest=${digest(token)}`,
      )
    ).rows as { n: number }[];
    return rows[0]!.n;
  });
const requestBody = (serviceId: string) => ({
  serviceId,
  consent: true,
  consentTextVersion: 'v1',
  contactPhone: '0912 345 678',
});

beforeAll(async () => {
  f = await fixture();
  port = (f.app.getHttpServer().address() as AddressInfo).port;
  conversation = uuid();
  [sampleA, sampleB, sampleC] = [uuid(), uuid(), uuid()] as [string, string, string];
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
    for (const [id, name, key] of [
      [sampleA, 'Mẫu - A', 'facial_basic'],
      [sampleB, 'Mẫu - B', 'head_spa'],
      [sampleC, 'Mẫu - C', 'sample_c'],
    ] as const) {
      await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind,sample_key)
        VALUES (${id},${f.tenant},${name},30,5,'room',${key})`);
      await tx.execute(
        sql`INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES (${f.tenant},${f.branch},${id})`,
      );
      await tx.execute(
        sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id) VALUES (${f.tenant},${f.branch},${f.actors.staff.userId},${id})`,
      );
    }
  });
});
afterAll(async () => {
  await f?.close();
});

// Runs first: later cases change the samples, this one only toggles f.service.
it('shows an empty list when the only ordinary service is switched off', async () => {
  const off = await setBranchService(f.service, { enabled: false });
  expect(off.status, off.text).toBe(200);
  const v = await view();
  expect(v.services).toEqual([]);
  expect(v.performers).toEqual([]);
  const on = await setBranchService(f.service, { enabled: true });
  expect(on.status, on.text).toBe(200);
});

it('hides untouched sample services on the public view but keeps the staff list', async () => {
  const v = await view();
  for (const id of [sampleA, sampleB, sampleC]) expect(ids(v)).not.toContain(id);
  expect(ids(v)).toContain(f.service);
  expect(v.performers.map((p) => p.id)).toContain(f.actors.staff.userId);
  const staff = await f.call('owner', 'GET', `/branches/${f.branch}/services`, undefined);
  expect(staff.status, staff.text).toBe(200);
  const rows = json(staff.text) as
    { id: string; enabled: boolean }[] | { items: { id: string; enabled: boolean }[] };
  const list = Array.isArray(rows) ? rows : rows.items;
  for (const id of [sampleA, sampleB, sampleC])
    expect(list.find((s) => s.id === id)).toMatchObject({ enabled: true });
});

it('blocks slots, hold and requests for an untouched sample service', async () => {
  const token = await link();
  const bad = await get(token, `/slots?service=${sampleC}&date=${day()}`);
  expect(bad.status, bad.text).toBe(400);
  expect(json(bad.text).code).toBe('BAD_REQUEST');
  const ok = await get(token, `/slots?service=${f.service}&date=${day()}`);
  expect(ok.status, ok.text).toBe(200);

  const before = await holdCount(token);
  const hold = await post(token, 'hold', { serviceId: sampleC, startsAt: f.body.startsAt });
  expect(hold.status, hold.text).toBe(400);
  expect(json(hold.text).code).toBe('BAD_REQUEST');
  expect(await holdCount(token)).toBe(before);

  const held = await post(token, 'hold', { serviceId: f.service, startsAt: f.body.startsAt });
  expect(held.status, held.text).toBe(200);
  const swapped = await post(token, 'requests', requestBody(sampleC), 'samples-key-001');
  expect(swapped.status, swapped.text).toBe(400);
  expect(json(swapped.text).code).toBe('BAD_REQUEST');
  expect(await appointmentCount(token)).toBe(0);
  const good = await post(token, 'requests', requestBody(f.service), 'samples-key-002');
  expect(good.status, good.text).toBe(201);
  const again = await post(token, 'requests', requestBody(f.service), 'samples-key-002');
  expect(again.status, again.text).toBe(201);
  expect(await appointmentCount(token)).toBe(1);
});

it('rejects a foreign tenant host for view and slots', async () => {
  const token = await link();
  for (const suffix of ['', `/slots?service=${sampleC}&date=${day()}`]) {
    const r = await get(token, suffix, true);
    expect(r.status, r.text).toBe(404);
    expect(json(r.text).code).toBe('BOOKING_LINK_INVALID');
  }
});

it('shows a sample service only after a real PATCH change', async () => {
  const same = await f.call('owner', 'PATCH', `/services/${sampleA}`, {
    version: 1,
    name: 'Mẫu - A',
  });
  expect(same.status, same.text).toBe(200);
  expect(json(same.text).version).toBe(1);
  expect(ids(await view())).not.toContain(sampleA);
  const changed = await f.call('owner', 'PATCH', `/services/${sampleA}`, {
    version: 1,
    name: 'Chăm sóc da',
  });
  expect(changed.status, changed.text).toBe(200);
  expect(json(changed.text).version).toBe(2);
  expect((await view()).services.find((s) => s.id === sampleA)?.name).toBe('Chăm sóc da');
});

it('shows a sample service only after a real branch change, and hides it again when disabled', async () => {
  const same = await setBranchService(sampleB, { enabled: true });
  expect(same.status, same.text).toBe(200);
  expect(ids(await view())).not.toContain(sampleB);
  const changed = await setBranchService(sampleB, { enabled: true, durationMinutes: 35 });
  expect(changed.status, changed.text).toBe(200);
  expect((await view()).services.find((s) => s.id === sampleB)?.durationMinutes).toBe(35);
  const off = await setBranchService(sampleB, { enabled: false });
  expect(off.status, off.text).toBe(200);
  expect(ids(await view())).not.toContain(sampleB);
});
