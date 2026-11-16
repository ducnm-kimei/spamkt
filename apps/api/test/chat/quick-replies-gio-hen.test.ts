// S4-07d: real HTTP, permissions and tenant transactions; no outbound messaging.
import { conversationQuickReplyListSchema, type PermissionScope } from '@spamkt/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { nearestConfirmedStart } from '../../src/modules/chat/quick-replies/appointment-label.repository.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { fixture, json, sql, uuid, withTenant } from '../booking/appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let account: string;
const start = '2096-01-01T18:45:00.000Z';
const label = '01:45 02/01/2096';
type Actor = 'owner' | 'sale' | 'staff' | 'createOnly' | 'manager';

beforeAll(async () => {
  f = await fixture();
  // Independent appointment scopes while all actors can reach the composer.
  await withTenant(f.tenant, async (tx) => {
    await lockRbacRevision(tx);
    const grants: [Actor, PermissionScope | null][] = [
      ['sale', 'assigned'],
      ['staff', 'own'],
      ['manager', 'branch'],
      ['createOnly', null],
    ];
    for (const [actor, scope] of grants) {
      const role = uuid();
      await tx.execute(
        sql`INSERT INTO roles(id,tenant_id,name) VALUES (${role},${f.tenant},${role})`,
      );
      await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
        VALUES (${f.tenant},${role},'chat.send','all')`);
      if (scope) {
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${f.tenant},${role},'appointment.view',${scope})`);
      }
      const branch = actor === 'manager' ? f.other : f.branch;
      // The shared fixture already assigned one role for this user/branch; replace it.
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id)
        VALUES (${uuid()},${f.tenant},${f.actors[actor].userId},${role},${branch})
        ON CONFLICT ON CONSTRAINT user_branch_roles_user_branch_key
        DO UPDATE SET role_id = EXCLUDED.role_id, updated_at = now()`);
    }
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.tenant},${f.other},${f.actors.owner.userId})`);
  });
  const made = await withTenant(f.tenant, (tx) =>
    createChannelAccount(
      tx,
      {
        tenantId: f.tenant,
        branchId: f.branch,
        kind: 'zalo_personal',
        createdBy: f.actors.owner.userId,
      },
      10,
    ),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  account = made.id;
  const reply = await f.call('owner', 'POST', '/quick-replies', {
    branchId: null,
    title: 'Appointment time',
    body: 'Hẹn {gio_hen}',
  });
  expect(reply.status, reply.text).toBe(201);
}, 60_000);
afterAll(async () => {
  await f?.close();
});

async function conversation(customerId: string | null, group = false) {
  const id = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO conversations
      (id,tenant_id,branch_id,channel_account_id,customer_id,thread_type,thread_id,status,status_at,last_message_at)
      VALUES (${id},${f.tenant},${f.branch},${account},${customerId},${group ? 'group' : 'user'},${uuid()},'new',now(),now())`),
  );
  return id;
}
async function customer(mergedInto: string | null = null) {
  const id = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO customers
      (id,tenant_id,primary_branch_id,source,merged_into_id,merged_at)
      VALUES (${id},${f.tenant},${f.branch},'manual',${mergedInto},${mergedInto ? sql`now()` : null})`),
  );
  return id;
}
async function appointment(
  customerId: string,
  opts: { at?: string; status?: string; performer?: string; branch?: string } = {},
) {
  const at = opts.at ?? start;
  const branch = opts.branch ?? f.branch;
  const performer = opts.performer ?? f.actors.staff.userId;
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${uuid()},${f.tenant},${customerId},${branch},${f.service},${performer},${at}::timestamptz,
        ${at}::timestamptz + interval '30 minutes',${at}::timestamptz + interval '35 minutes',
        ${opts.status ?? 'confirmed'},'staff',${f.actors.owner.userId})`),
  );
}
async function rendered(id: string, actor: Actor = 'owner') {
  const response = await f.call(actor, 'GET', `/conversations/${id}/quick-replies`, undefined);
  expect(response.status, response.text).toBe(200);
  return conversationQuickReplyListSchema.parse(json(response.text)).items[0]!;
}
const missing = { text: 'Hẹn ', missing: ['gio_hen'], tooLong: false };
const filled = { text: `Hẹn ${label}`, missing: [], tooLong: false };

it('fills the nearest future confirmed start in Vietnam time, ignoring other statuses and past starts', async () => {
  const c = await customer();
  await appointment(c, { at: '2096-01-05T00:00:00Z' });
  await appointment(c);
  for (const status of ['pending', 'cancelled', 'completed']) {
    await appointment(c, { at: '2095-01-01T00:00:00Z', status });
  }
  await appointment(c, { at: '2020-01-01T00:00:00Z' });
  expect(await rendered(await conversation(c))).toMatchObject(filled);
});

it('includes merged customer appointments under assigned scope in either conversation', async () => {
  const source = await customer(f.customer);
  await appointment(source);
  for (const c of [source, f.customer]) {
    expect(await rendered(await conversation(c), 'sale')).toMatchObject(filled);
  }
});

it('assigned scope excludes another customer even with chat.send all', async () => {
  const c = await customer();
  await appointment(c);
  expect(await rendered(await conversation(c), 'sale')).toMatchObject(missing);
});

it('own scope skips another performer and chooses the nearest visible appointment', async () => {
  const c = await customer();
  await appointment(c, {
    at: '2095-01-01T00:00:00Z',
    performer: f.actors.owner.userId,
    branch: f.other,
  });
  await appointment(c);
  expect(await rendered(await conversation(c), 'staff')).toMatchObject(filled);
  const other = await customer();
  await appointment(other, { performer: f.actors.owner.userId, branch: f.other });
  expect(await rendered(await conversation(other), 'staff')).toMatchObject(missing);
});

it('branch scope skips appointments outside its branches', async () => {
  const c = await customer();
  await appointment(c);
  const conv = await conversation(c);
  expect(await rendered(conv, 'manager')).toMatchObject(missing);
  await appointment(c, { performer: f.actors.owner.userId, branch: f.other });
  expect(await rendered(conv, 'manager')).toMatchObject(filled);
});

it('without appointment.view, without appointments, or for a group keeps missing', async () => {
  const c = await customer();
  await appointment(c);
  expect(await rendered(await conversation(c), 'createOnly')).toMatchObject(missing);
  expect(await rendered(await conversation(await customer()))).toMatchObject(missing);
  // The schema requires every user thread to have a customer; groups have no customer.
  expect(await rendered(await conversation(null, true))).toMatchObject(missing);
});

it('foreign tenant appointments cannot fill a local customer and reads create no audit or outbox', async () => {
  const c = await customer();
  await withTenant(f.foreignTenant, async (tx) => {
    const foreign = (
      await tx.execute<{ branch: string; service: string }>(sql`SELECT
        branch_id AS branch, service_id AS service FROM appointments WHERE id=${f.foreignAppointment}`)
    ).rows[0]!;
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${f.foreignTenant},${foreign.branch},${f.actors.foreign.userId})`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${uuid()},${f.foreignTenant},${f.foreignCustomer},${foreign.branch},${foreign.service},${f.actors.foreign.userId},
        ${start}::timestamptz,${start}::timestamptz+interval '30 minutes',${start}::timestamptz+interval '30 minutes',
        'confirmed','staff',${f.actors.foreign.userId})`);
  });
  const readForeign = (tenant: string) =>
    withTenant(tenant, (tx) =>
      nearestConfirmedStart(tx, {
        customerId: f.foreignCustomer,
        appointmentScope: {
          userId: f.actors.owner.userId,
          scope: { all: true, branchIds: [], assigned: false, own: false },
        },
      }),
    );
  expect(await readForeign(f.foreignTenant)).toEqual(new Date(start));
  expect(await readForeign(f.tenant)).toBeNull();
  const conv = await conversation(c);
  expect(await rendered(conv)).toMatchObject(missing);
  await appointment(c);
  const records = () =>
    withTenant(
      f.tenant,
      async (tx) =>
        (
          await tx.execute(sql`SELECT
          (SELECT jsonb_agg(to_jsonb(a)) FROM audit_logs a) AS audits,
          (SELECT jsonb_agg(to_jsonb(o)) FROM outbox_events o) AS outbox`)
        ).rows,
    );
  const before = await records();
  expect(await rendered(conv)).toMatchObject(filled);
  expect(await records()).toEqual(before);
  expect(JSON.stringify(before)).not.toContain(label);
  expect(f.logs.join('\n')).not.toContain(label);
});
