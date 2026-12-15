import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { APPOINTMENT_STATUSES } from '@spamkt/shared';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  fixture,
  insertAppointmentAt,
  json,
  withTenant,
  setStartMode,
  sql,
  uuid,
} from './appointments-write.fixture.js';
let f: Awaited<ReturnType<typeof fixture>>;
let id: string;
beforeAll(async () => {
  f = await fixture();
});
beforeEach(async () => {
  f.body.startsAt = new Date(new Date(f.body.startsAt).getTime() + 86400000).toISOString();
  const r = await f.call('owner', 'POST', '/appointments', f.body);
  expect(r.status, r.text).toBe(200);
  id = json(r.text).id as string;
});
afterAll(async () => {
  await f?.close();
});
const body = (route: string) =>
  route === 'reject'
    ? { version: 1, reasonCode: 'other', note: 'PRIVATE-REJECT 0912345678' }
    : { version: 1 };
const call = (
  route: string,
  actor: Parameters<typeof f.call>[0] = 'owner',
  b: unknown = body(route),
  target = id,
) => f.call(actor, 'POST', `/appointments/${target}/${route}`, b);
const snapshot = () =>
  withTenant(f.tenant, async (tx) => ({
    row: (await tx.execute(sql`SELECT status,version FROM appointments WHERE id=${id}`)).rows,
    history: (
      await tx.execute(
        sql`SELECT from_status,to_status,reason_code,reason FROM appointment_status_history WHERE appointment_id=${id} AND from_status IS NOT NULL`,
      )
    ).rows,
    events: (
      await tx.execute(
        sql`SELECT event_type,payload FROM outbox_events WHERE payload->>'appointmentId'=${id} AND event_type != 'appointment.pending'`,
      )
    ).rows,
    audit: (
      await tx.execute(
        sql`SELECT "after" FROM audit_logs WHERE object_id=${id} AND action='appointment.status_changed'`,
      )
    ).rows,
  }));
it.each(['confirm', 'reject'])(
  '%s enforces all four permission cases and malformed ids',
  async (route) => {
    const before = await snapshot();
    for (const [actor, status] of [
      ['sale', 403],
      ['manager', 404],
      ['foreign', 404],
    ] as const)
      expect((await call(route, actor)).status).toBe(status);
    expect((await call(route, 'owner', body(route), f.foreignAppointment)).status).toBe(404);
    expect((await call(route, 'owner', body(route), 'malformed')).status).toBe(404);
    expect((await call(route, 'owner', body(route), uuid())).status).toBe(404);
    expect(await snapshot()).toEqual(before);
    expect((await call(route)).status).toBe(200);
  },
);
it.each(
  ['confirm', 'reject'].flatMap((route) =>
    APPOINTMENT_STATUSES.map((status) => ({ route, status })),
  ),
)('$route from $status follows the shared transition table', async ({ route, status }) => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`UPDATE appointments SET status=${status},proposed_starts_at=starts_at,proposed_ends_at=ends_at,proposed_expires_at=starts_at WHERE id=${id}`,
    );
  });
  const r = await call(route);
  expect(r.status, r.text).toBe(status === 'pending' ? 200 : 409);
  if (status !== 'pending')
    expect(json(r.text).code).toBe(
      route === 'confirm' && status === 'proposed' ? 'INVALID_STATE' : 'INVALID_TRANSITION',
    );
});
it.each(['confirm', 'reject'])(
  '%s records one history, id-only outbox and closed audit without leaking notes',
  async (route) => {
    const r = await call(route);
    expect(r.status, r.text).toBe(200);
    expect(json(r.text).version).toBe(2);
    const state = await snapshot();
    const to = route === 'confirm' ? 'confirmed' : 'rejected';
    expect(state.history).toEqual([
      {
        from_status: 'pending',
        to_status: to,
        reason_code: route === 'reject' ? 'other' : null,
        reason: route === 'reject' ? 'PRIVATE-REJECT 0912345678' : null,
      },
    ]);
    expect(state.events).toEqual([
      { event_type: `appointment.${to}`, payload: { appointmentId: id } },
    ]);
    expect(state.audit).toEqual([
      {
        after: {
          from: 'pending',
          to,
          ...(route === 'reject' ? { reasonCode: 'other' } : {}),
        },
      },
    ]);
    expect(JSON.stringify(state.audit) + f.logs.join('')).not.toMatch(/PRIVATE-REJECT|0912345678/);
    expect((await call(route)).status).toBe(409);
    expect(await snapshot()).toEqual(state);
  },
);
it.each(['status', 'to'])('rejects Sale body escalation via %s without changes', async (key) => {
  // Add approval to the existing Sale role: only one role per user/branch is permitted.
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO role_permissions(tenant_id,role_id,permission_key,scope)
      SELECT tenant_id,role_id,'appointment.approve','branch' FROM user_branch_roles
      WHERE user_id=${f.actors.sale.userId} AND branch_id=${f.branch}`);
  });
  try {
    const before = await snapshot();
    for (const route of ['confirm', 'reject'])
      expect((await call(route, 'sale', { ...body(route), [key]: 'confirmed' })).status).toBe(422);
    expect(await snapshot()).toEqual(before);
  } finally {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`DELETE FROM role_permissions WHERE permission_key='appointment.approve'
        AND role_id IN (SELECT role_id FROM user_branch_roles
          WHERE user_id=${f.actors.sale.userId} AND branch_id=${f.branch})`);
    });
  }
});
it('requires a resource on confirmation even when none was saved', async () => {
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE appointments SET resource_id=NULL WHERE id=${id}`);
  });
  const r = await call('confirm');
  expect(r.status, r.text).toBe(422);
  expect(json(r.text).code).toBe('RESOURCE_REQUIRED');
});
it.each([
  { version: 0 },
  { version: 1, reasonCode: 'unbounded' },
  { version: 1, reasonCode: 'other', note: 'x'.repeat(301) },
])('strictly validates reject input %j', async (b) => {
  expect((await call('reject', 'owner', b)).status).toBe(422);
});
it('rolls back the complete transition when audit fails', async () => {
  const before = await snapshot();
  const spy = vi
    .spyOn(f.app.get(AuditWriter), 'record')
    .mockRejectedValueOnce(new Error('INJECTED'));
  try {
    expect((await call('reject')).status).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(await snapshot()).toEqual(before);
});
it.each([
  { duration: 10, cleanup: 0 },
  { duration: 60, cleanup: 10 },
])(
  'confirm preserves booked endsAt after service changes to $duration/$cleanup',
  async ({ duration, cleanup }) => {
    const before = await withTenant(
      f.tenant,
      async (tx) =>
        (await tx.execute(sql`SELECT ends_at FROM appointments WHERE id=${id}`)).rows[0],
    );
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE services SET duration_minutes=${duration},cleanup_minutes=${cleanup} WHERE id=${f.service}`,
      );
    });
    try {
      const r = await call('confirm');
      expect(r.status, r.text).toBe(200);
      const saved = json(r.text);
      const endsAt = new Date(before!.ends_at as Date).toISOString();
      expect(saved.endsAt).toBe(endsAt);
      expect(saved.blockedUntil).toBe(
        new Date(
          Math.max(Date.parse(endsAt), Date.parse(f.body.startsAt) + (duration + cleanup) * 60000),
        ).toISOString(),
      );
    } finally {
      await withTenant(f.tenant, async (tx) => {
        await tx.execute(
          sql`UPDATE services SET duration_minutes=30,cleanup_minutes=5 WHERE id=${f.service}`,
        );
      });
    }
  },
);
it('reject refuses the system-only proposal_expired reason without writes', async () => {
  const before = await snapshot();
  expect(
    (await call('reject', 'owner', { version: 1, reasonCode: 'proposal_expired' })).status,
  ).toBe(422);
  expect(await snapshot()).toEqual(before);
});
it.each(['confirm', 'reject'])('%s hides appointments at archived branches', async (route) => {
  const before = await snapshot();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`UPDATE branches SET status='archived',archived_at=clock_timestamp() WHERE id=${f.branch}`,
    );
  });
  try {
    expect((await call(route)).status).toBe(404);
    expect(await snapshot()).toEqual(before);
  } finally {
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`UPDATE branches SET status='active',archived_at=NULL WHERE id=${f.branch}`,
      );
    });
  }
});
it.each(['performer', 'resource'])(
  'confirm audits changed %s allocation with codes only',
  async (field) => {
    const resource = uuid();
    await withTenant(f.tenant, async (tx) => {
      if (field === 'performer') {
        await tx.execute(
          sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES (${f.tenant},${f.branch},${f.actors.owner.userId})`,
        );
        await tx.execute(
          sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id) VALUES (${f.tenant},${f.branch},${f.actors.owner.userId},${f.service})`,
        );
      } else {
        await tx.execute(
          sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind) VALUES (${resource},${f.tenant},${f.branch},'Alternate room','room')`,
        );
      }
    });
    const allocation =
      field === 'performer' ? { performerUserId: f.actors.owner.userId } : { resourceId: resource };
    const r = await call('confirm', 'owner', { version: 1, ...allocation });
    expect(r.status, r.text).toBe(200);
    expect(json(r.text)).toMatchObject(allocation);
    expect((await snapshot()).audit).toEqual([
      { after: { from: 'pending', to: 'confirmed', fieldCodes: [field] } },
    ]);
  },
);
it.each(['performer', 'resource'])(
  'confirm rejects a shortened service when the %s is busy only in the saved tail',
  async (field) => {
    const resource = uuid();
    await withTenant(f.tenant, async (tx) => {
      await tx.execute(
        sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id) VALUES (${f.tenant},${f.branch},${f.actors.owner.userId}) ON CONFLICT DO NOTHING`,
      );
      await tx.execute(
        sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id) VALUES (${f.tenant},${f.branch},${f.actors.owner.userId},${f.service}) ON CONFLICT DO NOTHING`,
      );
      await tx.execute(
        sql`INSERT INTO resources(id,tenant_id,branch_id,name,kind) VALUES (${resource},${f.tenant},${f.branch},${resource},'room')`,
      );
      await tx.execute(
        sql`UPDATE services SET duration_minutes=10,cleanup_minutes=0 WHERE id=${f.service}`,
      );
    });
    try {
      // The alternate pair is free from A; B occupies only the portion the new config removed.
      const occupied = await f.call('owner', 'POST', '/appointments', {
        ...f.body,
        startsAt: new Date(Date.parse(f.body.startsAt) + 15 * 60000).toISOString(),
        performerUserId: f.actors.owner.userId,
        resourceId: resource,
        status: 'confirmed',
      });
      expect(occupied.status, occupied.text).toBe(200);
      const before = await snapshot();
      const allocation =
        field === 'performer'
          ? { performerUserId: f.actors.owner.userId }
          : { resourceId: resource };
      const r = await call('confirm', 'owner', { version: 1, ...allocation });
      expect(r.status, r.text).toBe(409);
      expect(json(r.text).code).toBe('SLOT_TAKEN');
      expect(await snapshot()).toEqual(before);
    } finally {
      await withTenant(f.tenant, async (tx) => {
        await tx.execute(
          sql`UPDATE services SET duration_minutes=30,cleanup_minutes=5 WHERE id=${f.service}`,
        );
      });
    }
  },
);

// S18-03b: confirming rechecks the stored start against the tenant start rule.
const statusOf = (target: string) =>
  withTenant(
    f.tenant,
    async (tx) =>
      (
        await tx.execute<{ status: string }>(
          sql`SELECT status FROM appointments WHERE id=${target}`,
        )
      ).rows[0]!.status,
  );
it('S18-03b: confirm of a stored off-step start is refused in step mode and allowed in exact mode', async () => {
  const stored = await insertAppointmentAt(
    f,
    Date.parse(f.body.startsAt) + 10 * 3_600_000 + 17 * 60_000,
    'pending',
  );
  await setStartMode(f.tenant, 'step');
  const refused = await f.call('owner', 'POST', `/appointments/${stored}/confirm`, { version: 1 });
  expect(refused.status, refused.text).toBe(422);
  expect(json(refused.text).code).toBe('START_NOT_ON_STEP');
  expect(await statusOf(stored)).toBe('pending');
  await setStartMode(f.tenant, 'exact');
  try {
    const ok = await f.call('owner', 'POST', `/appointments/${stored}/confirm`, { version: 1 });
    expect(ok.status, ok.text).toBe(200);
    expect(await statusOf(stored)).toBe('confirmed');
  } finally {
    await setStartMode(f.tenant, 'step');
  }
});
