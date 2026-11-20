// S4-16c: appointment push delivery is checked against the same hand-authored recipient table as
// realtime and notifications. Postgres/Valkey, sessions, permissions, subscriptions and the real
// push runners are used; only the external PushTransport records delivery.
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppointmentActor,
  type AppointmentActorKey,
  type BuiltAppointment,
} from '../support/appointment-access.js';
import {
  APPOINTMENT_RECIPIENT_RULES,
  appointmentRecipientMatches,
} from '../support/appointment-recipients.js';
import { addRoleHolder, addRoleWithGrants, type RoleRef } from '../support/permission-world.js';
import {
  addDevice,
  pushCrypto,
  pushTenant,
  staffWithDevice,
  type Device,
  type PushTenant,
} from '../support/push-world.js';
import { config, openSession } from '../support/session-http.js';
import {
  createPushDeliveryHandlers,
  deliverToRecipients,
  type PushDeliveryDeps,
  type PushJob,
} from '../../src/modules/push/push-delivery.js';
import {
  GENERIC_PUSH_BODY,
  GENERIC_PUSH_TITLE,
  type AppointmentPushKind,
} from '../../src/modules/push/push-payload.js';
import { type PushTransport } from '../../src/modules/push/push-transport.js';
import { subscriptionCandidates } from '../../src/modules/push/push-delivery.repository.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { updateTenantProfile } from '../../src/modules/tenant/tenant.repository.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';

const redis = new Redis(redisOptions(config.redis));
redis.on('error', () => undefined);
const permissions = new PermissionsService(new PermissionCache(redis));
const sent: { who: string; appointment: string; kind: string; payload: Record<string, unknown> }[] =
  [];
const actorByEndpoint = new Map<string, string>();
const appointmentById = new Map<string, string>();
const transport: PushTransport = async (subscription, payload) => {
  const parsed = JSON.parse(payload) as Record<string, unknown>;
  sent.push({
    who: actorByEndpoint.get(subscription.endpoint) ?? 'unknown-actor',
    appointment: appointmentById.get(String(parsed.id)) ?? 'unknown-appointment',
    kind: String(parsed.kind),
    payload: parsed,
  });
  return { statusCode: 201 };
};
const deps: PushDeliveryDeps = {
  config: {
    push: {
      publicKey: 'synthetic-appointment-public-key',
      subject: 'mailto:synthetic@spamkt.vn',
      privateKey: () => 'synthetic-appointment-private-key',
    },
    pushDelivery: { enabled: true, userCap: 100, userWindowS: 3600, cooldownS: 1 },
  },
  permissions,
  crypto: pushCrypto,
  redis,
  logger: createLogger('debug', { write: () => undefined }),
  transport,
};
const handlers = createPushDeliveryHandlers(deps);
const notify = handlers['push.notify']![1] as JobRunner;
const jobOf = (tenantId: string): PushJob => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: (fn) => withTenant(tenantId, fn),
  delay: async () => {
    throw new Error('UNEXPECTED_DELAY');
  },
  rateLimit: async () => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});

interface ActorRef {
  readonly name: string;
  readonly tenant: 'main' | 'foreign';
  readonly userId: string;
  readonly device: Device;
  readonly access: AppointmentActor;
}
interface AppointmentCase {
  readonly key: string;
  readonly tenant: 'main' | 'foreign';
  readonly kind: AppointmentPushKind;
  readonly appointment: BuiltAppointment;
}
const tenants: PushTenant[] = [];
let main: PushTenant;
let foreign: PushTenant;
const actors: ActorRef[] = [];
const cases: AppointmentCase[] = [];

const tenantOf = (key: ActorRef['tenant']): PushTenant => (key === 'main' ? main : foreign);
function access(
  key: AppointmentActorKey,
  userId: string,
  branches: readonly ('q1' | 'q3')[],
  tenant: ActorRef['tenant'],
  assignedCustomerKeys: readonly string[] = [],
  grants?: AppointmentActor['grants'],
): AppointmentActor {
  return {
    key,
    userId,
    branches,
    assignedCustomerKeys,
    ...(tenant === 'foreign' ? { tenant: 'foreign' as const } : {}),
    ...(grants === undefined ? {} : { grants }),
  };
}

async function addCustomDevice(
  tenant: PushTenant,
  name: string,
  grants: readonly {
    permission:
      'appointment.view' | 'appointment.approve' | 'appointment.create' | 'booking.settings';
    scope: 'branch';
  }[],
): Promise<{ userId: string; device: Device }> {
  const roleId = await addRoleWithGrants(tenant, grants);
  const userId = await addRoleHolder(tenant, roleId, 'q1');
  const { sid } = await openSession(tenant.tenantId, userId);
  const device = await addDevice(tenant, { userId, sid });
  actorByEndpoint.set(device.endpoint, name);
  return { userId, device };
}

async function addAppointmentData(
  tenant: PushTenant,
  key: string,
  tenantKey: AppointmentCase['tenant'],
) {
  const serviceId = uuidv7();
  const customerId = uuidv7();
  const creator = tenant.roleIds.owner;
  const performer = actors.find(
    (actor) => actor.name === (tenantKey === 'main' ? 'technician' : 'foreignOwner'),
  );
  if (performer === undefined) throw new Error(`APPOINTMENT_PUSH_PERFORMER_MISSING ${tenantKey}`);
  const owner = await withTenant(tenant.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ userId: string }>(sql`SELECT user_id::text AS "userId"
      FROM user_branch_roles WHERE role_id=${creator} LIMIT 1`);
    if (rows[0] === undefined) throw new Error('APPOINTMENT_PUSH_OWNER_MISSING');
    return rows[0].userId;
  });
  await withTenant(tenant.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
      VALUES (${tenant.tenantId},${tenant.q1},${performer.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes)
      VALUES (${serviceId},${tenant.tenantId},${`Matrix service ${serviceId}`},30)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${tenant.tenantId},${tenant.q1},${serviceId})`);
    await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source,full_name)
      VALUES (${customerId},${tenant.tenantId},${tenant.q1},'manual','Private matrix customer')`);
    await tx.execute(sql`INSERT INTO appointments
      (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,
       starts_at,ends_at,blocked_until,proposed_starts_at,proposed_ends_at,proposed_expires_at)
      VALUES (${uuidv7()},${tenant.tenantId},${customerId},${tenant.q1},${serviceId},
        ${performer.userId},
       ${key === 'appointment_proposal_failed' ? 'proposed' : key === 'appointment_assigned' ? 'confirmed' : 'pending'},
       'staff',${owner},now()+interval '2 days',now()+interval '2 days 30 minutes',
       now()+interval '2 days 35 minutes',
       ${key === 'appointment_proposal_failed' ? sql`now()+interval '3 days'` : sql`NULL`},
       ${key === 'appointment_proposal_failed' ? sql`now()+interval '3 days 30 minutes'` : sql`NULL`},
       ${key === 'appointment_proposal_failed' ? sql`now()+interval '4 days'` : sql`NULL`})`);
  });
  const appointmentId = await withTenant(tenant.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM appointments
      WHERE customer_id=${customerId}::uuid`);
    if (rows[0] === undefined) throw new Error(`APPOINTMENT_PUSH_INSERT_FAILED ${key}`);
    return rows[0].id;
  });
  const status =
    key === 'appointment_proposal_failed'
      ? 'proposed'
      : key === 'appointment_assigned'
        ? 'confirmed'
        : 'pending';
  const appointment: BuiltAppointment = {
    id: appointmentId,
    branchId: 'q1',
    status,
    customerKey: `${tenantKey}-${key}`,
    performerKey: key === 'appointment_assigned' ? 'technician' : null,
    tenant: tenantKey,
  };
  appointmentById.set(appointmentId, key);
  return appointment;
}

async function createNotification(tenant: PushTenant, actor: ActorRef, item: AppointmentCase) {
  const notificationId = uuidv7();
  await withTenant(tenant.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO notifications
      (id,tenant_id,user_id,kind,conversation_id,ref_id,dedupe_key)
      VALUES (${notificationId},${tenant.tenantId},${actor.userId},${item.kind},NULL,
        ${item.appointment.id},${`appointment-matrix:${notificationId}`})`),
  );
  return notificationId;
}

async function clearClaims() {
  for (const tenant of tenants) {
    const keys: string[] = [];
    for await (const batch of redis.scanStream({
      match: `spamkt:push:*${tenant.tenantId}*`,
      count: 1000,
    }))
      keys.push(...(batch as string[]));
    if (keys.length > 0) await redis.del(...keys);
  }
}
const reset = async () => {
  sent.length = 0;
  await clearClaims();
};
const expectedNames = (item: AppointmentCase, recipients = actors) => {
  const rule = APPOINTMENT_RECIPIENT_RULES.find(
    (candidate) => candidate.channel === 'push' && candidate.name === item.kind,
  )!;
  return recipients
    .filter(
      (actor) =>
        actor.tenant === item.tenant &&
        appointmentRecipientMatches(rule, actor.access, item.appointment),
    )
    .map((actor) => actor.name)
    .sort();
};
const actualNames = (item: AppointmentCase) =>
  sent
    .filter((entry) => entry.appointment === item.key && entry.kind === item.kind)
    .map((entry) => entry.who)
    .sort();

beforeAll(async () => {
  main = await pushTenant(uuidv7());
  foreign = await pushTenant(uuidv7());
  tenants.push(main, foreign);
  const members: {
    name: string;
    tenant: PushTenant;
    key: AppointmentActorKey;
    role: RoleRef;
    loc: 'chain' | 'q1' | 'q3';
    branches: ('q1' | 'q3')[];
  }[] = [
    {
      name: 'owner',
      tenant: main,
      key: 'owner',
      role: 'owner',
      loc: 'chain',
      branches: ['q1', 'q3'],
    },
    {
      name: 'managerQ1',
      tenant: main,
      key: 'managerQ1',
      role: 'manager',
      loc: 'q1',
      branches: ['q1'],
    },
    {
      name: 'managerQ3',
      tenant: main,
      key: 'managerQ3',
      role: 'manager',
      loc: 'q3',
      branches: ['q3'],
    },
    {
      name: 'doctor',
      tenant: main,
      key: 'doctor',
      role: 'doctor',
      loc: 'chain',
      branches: ['q1', 'q3'],
    },
    { name: 'sale', tenant: main, key: 'sale', role: 'sale', loc: 'q1', branches: ['q1'] },
    {
      name: 'technician',
      tenant: main,
      key: 'technician',
      role: 'technician',
      loc: 'q1',
      branches: ['q1'],
    },
    {
      name: 'foreignOwner',
      tenant: foreign,
      key: 'owner',
      role: 'owner',
      loc: 'chain',
      branches: ['q1', 'q3'],
    },
  ];
  for (const item of members) {
    const member = await staffWithDevice(item.tenant, [{ role: item.role, loc: item.loc }]);
    const tenantKey = item.tenant === main ? 'main' : 'foreign';
    const actor: ActorRef = {
      ...item,
      tenant: tenantKey,
      userId: member.userId,
      device: member.device,
      access: access(item.key, member.userId, item.branches, tenantKey),
    };
    actors.push(actor);
    actorByEndpoint.set(member.device.endpoint, item.name);
  }
  const multi = await staffWithDevice(main, [
    { role: 'manager', loc: 'q1' },
    { role: 'sale', loc: 'q3' },
  ]);
  actors.push({
    name: 'multi',
    tenant: 'main',
    userId: multi.userId,
    device: multi.device,
    access: access('managerQ1', multi.userId, ['q1'], 'main', [], {
      'appointment.view': 'branch',
      'appointment.approve': 'branch',
    }),
  });
  actorByEndpoint.set(multi.device.endpoint, 'multi');
  const viewOnly = await addCustomDevice(main, 'viewOnly', [
    { permission: 'appointment.view', scope: 'branch' },
  ]);
  actors.push({
    name: 'viewOnly',
    tenant: 'main',
    userId: viewOnly.userId,
    device: viewOnly.device,
    access: access('viewOnly', viewOnly.userId, ['q1'], 'main', [], {
      'appointment.view': 'branch',
    }),
  });
  const settingsOnly = await addCustomDevice(main, 'settingsOnly', [
    { permission: 'booking.settings', scope: 'branch' },
  ]);
  actors.push({
    name: 'settingsOnly',
    tenant: 'main',
    userId: settingsOnly.userId,
    device: settingsOnly.device,
    access: access('settingsOnly', settingsOnly.userId, ['q1'], 'main', [], {
      'booking.settings': 'branch',
    }),
  });
  const createOnly = await addCustomDevice(main, 'createOnly', [
    { permission: 'appointment.create', scope: 'branch' },
  ]);
  actors.push({
    name: 'createOnly',
    tenant: 'main',
    userId: createOnly.userId,
    device: createOnly.device,
    access: access('createOnly', createOnly.userId, ['q1'], 'main', [], {
      'appointment.create': 'branch',
    }),
  });
  const revocable = await addCustomDevice(main, 'revocable', [
    { permission: 'appointment.view', scope: 'branch' },
    { permission: 'appointment.approve', scope: 'branch' },
  ]);
  actors.push({
    name: 'revocable',
    tenant: 'main',
    userId: revocable.userId,
    device: revocable.device,
    access: access('managerQ1', revocable.userId, ['q1'], 'main', [], {
      'appointment.view': 'branch',
      'appointment.approve': 'branch',
    }),
  });
  for (const tenant of tenants)
    await withTenant(tenant.tenantId, (tx) =>
      updateTenantProfile(tx, tenant.tenantId, { pushPrivacy: true }),
    );
  for (const tenant of tenants) {
    const tenantKey = tenant === main ? 'main' : 'foreign';
    const kinds =
      tenantKey === 'main'
        ? ([
            'appointment_pending',
            'appointment_pending_overdue',
            'appointment_proposal_failed',
            'appointment_assigned',
          ] as const)
        : (['appointment_pending'] as const);
    for (const key of kinds) {
      const appointment = await addAppointmentData(tenant, key, tenantKey);
      cases.push({ key, tenant: tenantKey, kind: key, appointment });
    }
  }
}, 180_000);

beforeEach(async () => reset());
afterAll(async () => {
  if (tenants.length > 0) await clearClaims();
  redis.disconnect();
  await closeDatabase();
});

describe('appointment push recipient table', () => {
  it('delivers the four appointment kinds only to table recipients', async () => {
    for (const item of cases) {
      await reset();
      for (const actor of actors.filter((candidate) => candidate.tenant === item.tenant)) {
        const notificationId = await createNotification(tenantOf(item.tenant), actor, item);
        await notify.run({ notificationId }, jobOf(tenantOf(item.tenant).tenantId));
      }
      expect(actualNames(item), `${item.tenant} ${item.kind}`).toEqual(expectedNames(item));
      expect(
        sent.every(
          (entry) => entry.who !== 'unknown-actor' && entry.appointment !== 'unknown-appointment',
        ),
      ).toBe(true);
      expect(sent.map((entry) => entry.payload)).toEqual(
        expectedNames(item).map(() => ({
          v: 1,
          kind: item.kind,
          id: item.appointment.id,
          title: GENERIC_PUSH_TITLE,
          body: GENERIC_PUSH_BODY,
        })),
      );
    }
  }, 180_000);

  it('unfiltered candidates fail exactly for actors excluded by the table', async () => {
    const appointment = await addAppointmentData(main, 'appointment_pending', 'main');
    const item: AppointmentCase = {
      key: 'unfiltered-pending',
      tenant: 'main',
      kind: 'appointment_pending',
      appointment,
    };
    appointmentById.set(appointment.id, item.key);
    const job = jobOf(main.tenantId);
    const recipients = await job.inTenant((tx) => subscriptionCandidates(tx));
    expect([...recipients.keys()].sort()).toEqual(
      actors
        .filter((actor) => actor.tenant === 'main')
        .map((actor) => actor.userId)
        .sort(),
    );
    await deliverToRecipients(deps, job, {
      kind: 'appointment_pending',
      appointmentId: item.appointment.id,
      sentAtMs: Date.now(),
      name: null,
      privacy: true,
      recipients,
    });
    const expected = expectedNames(item);
    const actual = actualNames(item);
    const bad = actors
      .filter((actor) => actor.tenant === 'main')
      .filter((actor) => expected.includes(actor.name) !== actual.includes(actor.name))
      .map(
        (actor) =>
          `${actor.name} ${expected.includes(actor.name) ? 1 : 0}->${actual.includes(actor.name) ? 1 : 0}`,
      )
      .sort();
    const zeroWithDevice = actors
      .filter((actor) => actor.tenant === 'main' && !expected.includes(actor.name))
      .map((actor) => `${actor.name} 0->1`)
      .sort();
    expect(zeroWithDevice.length).toBeGreaterThan(0);
    expect(bad).toEqual(zeroWithDevice);
    await reset();
    for (const actor of actors.filter((candidate) => candidate.tenant === 'main')) {
      const notificationId = await createNotification(main, actor, item);
      await notify.run({ notificationId }, job);
    }
    expect(actualNames(item)).toEqual(expected);
  }, 120_000);

  it('permission revoked before the event creates no notification and sends no push', async () => {
    const actor = actors.find((candidate) => candidate.name === 'revocable')!;
    const appointment = await addAppointmentData(main, 'appointment_pending', 'main');
    const item: AppointmentCase = {
      key: 'revoked-pending',
      tenant: 'main',
      kind: 'appointment_pending',
      appointment,
    };
    appointmentById.set(appointment.id, item.key);
    expect(await permissions.effectivePermissions(main.tenantId, actor.userId)).toBeDefined();
    const roleId = await withTenant(main.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ roleId: string }>(sql`SELECT role_id::text AS "roleId"
        FROM user_branch_roles WHERE user_id=${actor.userId}::uuid`);
      if (rows[0] === undefined) throw new Error('APPOINTMENT_REVOKE_ROLE_MISSING');
      return rows[0].roleId;
    });
    const removed = await withTenant(main.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      return tx.execute<{
        scope: string;
      }>(sql`DELETE FROM role_permissions WHERE role_id=${roleId}::uuid
        AND permission_key='appointment.approve' RETURNING scope`);
    });
    if (removed.rows[0] === undefined) throw new Error('APPOINTMENT_APPROVE_GRANT_MISSING');
    try {
      const notifyRunner = WORKER_REGISTRATIONS.filter(
        (registration) => registration.queue === 'reminder',
      )
        .flatMap((registration) => Object.entries(registration.handlers))
        .find(([key]) => key === 'appointment.notify')?.[1]?.[1] as JobRunner;
      await notifyRunner.run(
        { appointmentId: item.appointment.id, kind: 'appointment_pending' },
        {
          tenantId: main.tenantId,
          jobId: uuidv7(),
          inTenant: (fn) => withTenant(main.tenantId, fn),
          delay: async () => {
            throw new Error('UNEXPECTED_DELAY');
          },
          rateLimit: async () => {
            throw new Error('UNEXPECTED_RATE_LIMIT');
          },
        },
      );
      const beforePush = await withTenant(main.tenantId, (tx) =>
        tx.execute(sql`SELECT 1 FROM notifications WHERE ref_id=${item.appointment.id}::uuid
          AND user_id=${actor.userId}::uuid AND kind='appointment_pending'`),
      );
      expect(beforePush.rows).toEqual([]);
      const notificationId = await createNotification(main, actor, item);
      await notify.run({ notificationId }, jobOf(main.tenantId));
      expect(sent.filter((entry) => entry.who === actor.name)).toEqual([]);

      const rule = APPOINTMENT_RECIPIENT_RULES.find(
        (candidate) => candidate.channel === 'push' && candidate.name === 'appointment_pending',
      )!;
      const currentActor: ActorRef = {
        ...actor,
        access: {
          ...actor.access,
          grants: { 'appointment.view': 'branch' },
        },
      };
      expect(appointmentRecipientMatches(rule, currentActor.access, item.appointment)).toBe(false);
    } finally {
      await withTenant(main.tenantId, async (tx) => {
        await lockRbacRevision(tx);
        await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
          VALUES (${main.tenantId},${roleId}::uuid,'appointment.approve',${removed.rows[0]!.scope})`);
      });
    }
  }, 120_000);
});
