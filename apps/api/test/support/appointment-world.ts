// S4-16a: appointments over the known customer world. The returned BuiltAppointment rows are
// assembled while inserting them; the independent access model does not read fixture state back.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AppointmentStatus } from '@spamkt/shared';
import type { BuiltAppointment } from './appointment-access.js';
import { withTenant } from '../../src/platform/db/index.js';
import { buildCustomerWorld, type CustomerWorld } from './customer-world.js';
import type { DocMatrix } from './chat-access.js';
import { addRoleHolder, addRoleWithGrants, type TenantWorld } from './permission-world.js';

const APPOINTMENT_STATUSES = [
  'pending',
  'proposed',
  'confirmed',
  'rejected',
  'checked_in',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
] as const;

interface AppointmentSpec {
  readonly tenant: BuiltAppointment['tenant'];
  readonly branchId: BuiltAppointment['branchId'];
  readonly customerKey: string;
  readonly performerKey: string | null;
  readonly status: AppointmentStatus;
}

const fixtureActor = (world: CustomerWorld, key: string) => {
  const actor = world.cw.actors.find((candidate) => candidate.key === key);
  if (actor === undefined) throw new Error(`FIXTURE_ACTOR_MISSING ${key}`);
  return actor;
};

async function insertAppointments(
  tenant: TenantWorld,
  branchIds: { readonly q1: string; readonly q3: string },
  serviceId: string,
  creatorId: string,
  specs: readonly AppointmentSpec[],
  customerIds: ReadonlyMap<string, string>,
  performerIds: ReadonlyMap<string, string>,
): Promise<BuiltAppointment[]> {
  const result: BuiltAppointment[] = [];
  const start = new Date(Date.now() + 7 * 86400000);
  start.setUTCHours(5, 0, 0, 0);
  for (const [index, spec] of specs.entries()) {
    const id = uuidv7();
    const customerId = customerIds.get(spec.customerKey);
    if (customerId === undefined) throw new Error(`FIXTURE_CUSTOMER_MISSING ${spec.customerKey}`);
    const performerId = spec.performerKey === null ? null : performerIds.get(spec.performerKey);
    if (spec.performerKey !== null && performerId === undefined) {
      throw new Error(`FIXTURE_PERFORMER_MISSING ${spec.performerKey}`);
    }
    const begins = new Date(start.getTime() + index * 3600000);
    const ends = new Date(begins.getTime() + 1800000);
    const blockedUntil = new Date(ends.getTime() + 300000);
    const branchId = branchIds[spec.branchId];
    const tenantId = tenant.tenantId;
    await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO appointments
        (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,
         blocked_until,proposed_starts_at,proposed_ends_at,proposed_expires_at,status,source,created_by)
        VALUES (${id},${tenantId},${customerId},${branchId},${serviceId},${performerId},
         ${begins},${ends},${blockedUntil},
         ${spec.status === 'proposed' ? begins : null},
         ${spec.status === 'proposed' ? ends : null},
         ${spec.status === 'proposed' ? new Date(ends.getTime() + 3600000) : null},
         ${spec.status},'staff',${creatorId})`);
    });
    result.push({
      id,
      branchId: spec.branchId,
      status: spec.status,
      customerKey: spec.customerKey,
      performerKey: spec.performerKey,
      tenant: spec.tenant,
    });
  }
  return result;
}

/** Build appointments on the fresh tenants and customers built by S3-20b. */
export async function buildAppointmentWorld(
  bindHost: (host: string, tenantId: string) => void,
  matrix: DocMatrix,
): Promise<BuiltAppointment[]>;
export async function buildAppointmentWorld(world: CustomerWorld): Promise<BuiltAppointment[]>;
export async function buildAppointmentWorld(
  worldOrBindHost: CustomerWorld | ((host: string, tenantId: string) => void),
  matrix?: DocMatrix,
): Promise<BuiltAppointment[]> {
  let world: CustomerWorld;
  if (typeof worldOrBindHost === 'function') {
    if (matrix === undefined) throw new Error('FIXTURE_PERMISSION_MATRIX_MISSING');
    world = await buildCustomerWorld(worldOrBindHost, matrix);
  } else {
    world = worldOrBindHost;
  }
  const main = world.cw.a;
  const foreign = world.cw.b;
  const owner = fixtureActor(world, 'owner');
  // chat-world's dedicated Sale at Q1 is the appointment fixture's `sale` actor; the base `sale`
  // actor is assigned to Q3 for the broader customer/chat matrix.
  const sale = fixtureActor(world, 'saleQ1');
  const technician = fixtureActor(world, 'technician');
  const saleCustomer = world.customers.find((customer) => customer.key === 'c-q1-mine-saleQ1');
  if (
    saleCustomer === undefined ||
    !world.customers.some((customer) => customer.key === 'c-q1-other') ||
    !world.customers.some((customer) => customer.key === 'c-q3-none') ||
    !world.customers.some((customer) => customer.key === 'c-b-q1')
  ) {
    throw new Error('FIXTURE_APPOINTMENT_CUSTOMER_MISSING');
  }
  if (!saleCustomer.assigneeRows.some((row) => row.userId === sale.userId && row.kind === 'sale')) {
    throw new Error('FIXTURE_SALE_CUSTOMER_NOT_ASSIGNED');
  }
  // Distinct holders make branch-specific grants and custom-role cases available to downstream tests.
  await addRoleHolder(main, main.roleIds.manager, 'q3');
  const viewOnlyRole = await addRoleWithGrants(main, [
    { permission: 'appointment.view', scope: 'branch' },
  ]);
  const settingsOnlyRole = await addRoleWithGrants(main, [
    { permission: 'booking.settings', scope: 'branch' },
  ]);
  const createOnlyRole = await addRoleWithGrants(main, [
    { permission: 'appointment.create', scope: 'branch' },
  ]);
  await Promise.all([
    addRoleHolder(main, viewOnlyRole, 'q1'),
    addRoleHolder(main, settingsOnlyRole, 'q1'),
    addRoleHolder(main, createOnlyRole, 'q1'),
  ]);

  const serviceIds = { main: uuidv7(), foreign: uuidv7() };
  const otherPerformerId = owner.userId;
  await withTenant(main.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services
      (id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind)
      VALUES (${serviceIds.main},${main.tenantId},'Appointment fixture service',30,5,'room')`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${main.tenantId},${main.q1},${serviceIds.main}),
             (${main.tenantId},${main.q3},${serviceIds.main})`);
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${main.tenantId},${main.q1},${technician.userId}),
             (${main.tenantId},${main.q1},${otherPerformerId}),
             (${main.tenantId},${main.q3},${otherPerformerId})`);
    await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
      VALUES (${main.tenantId},${main.q1},${technician.userId},${serviceIds.main}),
             (${main.tenantId},${main.q1},${otherPerformerId},${serviceIds.main}),
             (${main.tenantId},${main.q3},${otherPerformerId},${serviceIds.main})`);
  });
  await withTenant(foreign.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services
      (id,tenant_id,name,duration_minutes,cleanup_minutes,resource_kind)
      VALUES (${serviceIds.foreign},${foreign.tenantId},'Appointment fixture service',30,5,'room')`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${foreign.tenantId},${foreign.q1},${serviceIds.foreign})`);
  });

  const customerIds = new Map<string, string>(
    world.customers.map((customer) => [customer.key, customer.id]),
  );
  const mainPerformers = new Map([
    ['technician', technician.userId],
    ['owner', otherPerformerId],
  ]);
  const mainSpecs: AppointmentSpec[] = [
    ...APPOINTMENT_STATUSES.map((status) => ({
      tenant: 'main' as const,
      branchId: 'q1' as const,
      customerKey: 'c-q1-mine-saleQ1',
      performerKey: 'technician',
      status,
    })),
    {
      tenant: 'main',
      branchId: 'q1',
      customerKey: 'c-q1-other',
      performerKey: 'technician',
      status: 'confirmed',
    },
    {
      tenant: 'main',
      branchId: 'q3',
      customerKey: 'c-q3-none',
      performerKey: 'owner',
      status: 'confirmed',
    },
    {
      tenant: 'main',
      branchId: 'q1',
      customerKey: 'c-q1-mine-saleQ1',
      performerKey: 'owner',
      status: 'confirmed',
    },
  ];
  const built = await insertAppointments(
    main,
    { q1: main.q1, q3: main.q3 },
    serviceIds.main,
    owner.userId,
    mainSpecs,
    customerIds,
    mainPerformers,
  );
  const foreignBuilt = await insertAppointments(
    foreign,
    { q1: foreign.q1, q3: foreign.q1 },
    serviceIds.foreign,
    world.cw.senders.b,
    [
      {
        tenant: 'foreign',
        branchId: 'q1',
        customerKey: 'c-b-q1',
        performerKey: null,
        status: 'cancelled',
      },
    ],
    customerIds,
    new Map<string, string>(),
  );

  return [...built, ...foreignBuilt];
}
