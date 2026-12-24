import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { createApp } from '../../src/app.module.js';
import { withTenant, closeDatabase } from '../../src/platform/db/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { send } from '../support/http.js';
import { config, signedIn, json } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';
export { json, withTenant, sql, uuid };
/** S18-03b: set the tenant start mode (callers restore `step` in `finally`). */
export const setStartMode = (tenant: string, mode: 'step' | 'exact') =>
  withTenant(tenant, (tx) =>
    tx.execute(
      sql`UPDATE tenants SET settings = settings || jsonb_build_object('booking', coalesce(settings->'booking','{}'::jsonb) || jsonb_build_object('startMode', ${mode}::text))`,
    ),
  );
export async function fixture() {
  const tenant = await createTestTenant();
  const foreignTenant = await createTestTenant();
  const actors = {
    owner: await signedIn(tenant, 'Owner'),
    sale: await signedIn(tenant, 'Sale'),
    staff: await signedIn(tenant, 'Staff'),
    manager: await signedIn(tenant, 'Manager'),
    createOnly: await signedIn(tenant, 'Create only'),
    noAccess: await signedIn(tenant, 'No access'),
    foreign: await signedIn(foreignTenant, 'Foreign'),
  };
  const branch = uuid(),
    other = uuid(),
    service = uuid(),
    customer = uuid(),
    unassigned = uuid(),
    resource = uuid();
  const start = new Date(Date.now() + 2 * 86400000);
  start.setUTCHours(5, 0, 0, 0);
  await withTenant(tenant, async (tx) => {
    const roles = await seedSystemRoles(tx, tenant);
    await tx.execute(
      sql`INSERT INTO branches(id,tenant_id,name) VALUES (${branch},${tenant},'A'),(${other},${tenant},'B')`,
    );
    for (const key of ['owner', 'sale', 'staff', 'manager'] as const) {
      const role = key === 'staff' ? roles.technician : roles[key];
      await tx.execute(
        sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id) VALUES (${uuid()},${tenant},${actors[key].userId},${role},${key === 'owner' ? null : key === 'manager' ? other : branch})`,
      );
    }
    const createRole = uuid();
    await tx.execute(
      sql`INSERT INTO roles(id,tenant_id,name) VALUES (${createRole},${tenant},'Create only')`,
    );
    await tx.execute(
      sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope) VALUES (${tenant},${createRole},'appointment.create','all')`,
    );
    await tx.execute(
      sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id,branch_id) VALUES (${uuid()},${tenant},${actors.createOnly.userId},${createRole},${branch})`,
    );
    await tx.execute(
      sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind) VALUES (${service},${tenant},'Treatment',30,5,'room')`,
    );
    await tx.execute(
      sql`INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES (${tenant},${branch},${service}),(${tenant},${other},${service})`,
    );
    await tx.execute(
      sql`INSERT INTO branch_booking_settings(tenant_id,branch_id,min_lead_minutes,max_advance_days) VALUES (${tenant},${branch},0,90)`,
    );
    await tx.execute(
      sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES (${tenant},${branch},${actors.staff.userId})`,
    );
    await tx.execute(
      sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id) VALUES (${tenant},${branch},${actors.staff.userId},${service})`,
    );
    await tx.execute(
      sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind) VALUES (${resource},${tenant},${branch},'Room','room')`,
    );
    await tx.execute(
      sql`INSERT INTO customers(id,tenant_id,source,full_name) VALUES (${customer},${tenant},'manual','Private customer'),(${unassigned},${tenant},'manual','Private other')`,
    );
    await tx.execute(
      sql`INSERT INTO customer_assignees(tenant_id,customer_id,user_id,kind) VALUES (${tenant},${customer},${actors.sale.userId},'sale')`,
    );
    for (let weekday = 1; weekday <= 7; weekday += 1)
      await tx.execute(sql`INSERT INTO branch_opening_hours(tenant_id,branch_id,weekday,opens_at,closes_at)
        VALUES (${tenant},${branch},${weekday},'00:00','23:00')`);
  });
  const foreignAppointment = uuid(),
    foreignCustomer = uuid(),
    foreignBranch = uuid(),
    foreignService = uuid();
  await withTenant(foreignTenant, async (tx) => {
    const roles = await seedSystemRoles(tx, foreignTenant);
    await tx.execute(
      sql`INSERT INTO user_branch_roles(id,tenant_id,user_id,role_id) VALUES (${uuid()},${foreignTenant},${actors.foreign.userId},${roles.owner})`,
    );
  });
  await withTenant(foreignTenant, async (tx) => {
    await tx.execute(
      sql`INSERT INTO branches(id,tenant_id,name) VALUES (${foreignBranch},${foreignTenant},'Foreign')`,
    );
    await tx.execute(
      sql`INSERT INTO services(id,tenant_id,name,duration_minutes) VALUES (${foreignService},${foreignTenant},'Foreign',30)`,
    );
    await tx.execute(
      sql`INSERT INTO branch_services(tenant_id,branch_id,service_id) VALUES (${foreignTenant},${foreignBranch},${foreignService})`,
    );
    await tx.execute(
      sql`INSERT INTO customers(id,tenant_id,source) VALUES (${foreignCustomer},${foreignTenant},'manual')`,
    );
    await tx.execute(
      sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,starts_at,ends_at,blocked_until,status,source,created_by) VALUES (${foreignAppointment},${foreignTenant},${foreignCustomer},${foreignBranch},${foreignService},${start},${new Date(start.getTime() + 1800000)},${new Date(start.getTime() + 1800000)},'cancelled','staff',${actors.foreign.userId})`,
    );
  });
  const logs: string[] = [];
  const app = await createApp(
    config,
    createLogger('debug', {
      write: (line) => {
        logs.push(String(line));
      },
    }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => (req.headers.host?.startsWith('foreign') ? foreignTenant : tenant),
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  const call = (
    actor: keyof typeof actors,
    method: string,
    path: string,
    body: unknown,
    key = uuid(),
  ) =>
    send(port, method, `${actor === 'foreign' ? 'foreign' : 'write'}.spa.localhost:${port}`, path, {
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${actors[actor].token}`, 'idempotency-key': key },
    });
  const body = {
    customerId: customer,
    branchId: branch,
    serviceId: service,
    startsAt: start.toISOString(),
    performerUserId: actors.staff.userId,
    resourceId: resource,
  };
  return {
    tenant,
    foreignTenant,
    foreignAppointment,
    foreignCustomer,
    actors,
    branch,
    other,
    customer,
    unassigned,
    resource,
    service,
    body,
    call,
    logs,
    app,
    close: async () => {
      await app.close();
      await closeDatabase();
    },
  };
}

/** S18-03b: insert an appointment straight into the DB at an arbitrary (maybe off-step) start. */
export async function insertAppointmentAt(
  f: Awaited<ReturnType<typeof fixture>>,
  startsAtMs: number,
  status: 'pending' | 'confirmed',
) {
  const id = uuid();
  const ends = new Date(startsAtMs + 30 * 60_000);
  const blocked = new Date(startsAtMs + 35 * 60_000);
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,status,source,created_by)
      VALUES (${id},${f.tenant},${f.customer},${f.branch},${f.service},${f.actors.staff.userId},${f.resource},${new Date(startsAtMs)},${ends},${blocked},${status},'staff',${f.actors.owner.userId})`),
  );
  return id;
}
