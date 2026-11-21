import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixture, json, sql, uuid, withTenant } from '../booking/appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let requestId: string;

beforeAll(async () => {
  f = await fixture();
  requestId = uuid();
  await withTenant(f.tenant, async (tx) => {
    // Give the second manager coverage of the request branch as well.
    await tx.execute(sql`INSERT INTO user_branch_roles (id, tenant_id, branch_id, user_id, role_id)
      SELECT ${uuid()}::uuid, tenant_id, ${f.branch}::uuid, user_id, role_id FROM user_branch_roles
      WHERE user_id = ${f.actors.manager.userId}::uuid AND branch_id = ${f.other}::uuid`);
    await tx.execute(sql`INSERT INTO time_off_requests
      (id, tenant_id, branch_id, user_id, starts_at, ends_at, status, requested_by)
      VALUES (${requestId}::uuid, ${f.tenant}::uuid, ${f.branch}::uuid, ${f.actors.staff.userId}::uuid,
        ${f.body.startsAt}::timestamptz, ${f.body.startsAt}::timestamptz + interval '1 hour',
        'pending', ${f.actors.staff.userId}::uuid)`);
  });
}, 60_000);

afterAll(async () => {
  await f?.close();
});

describe('time-off decision concurrency', () => {
  it('commits one decision and reports a stale version to the concurrent manager', async () => {
    const replies = await Promise.all(
      (['owner', 'manager'] as const).map((actor) =>
        f.call(actor, 'POST', `/branches/${f.branch}/time-off/${requestId}/approve`, {
          version: 1,
        }),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(json(replies.find((r) => r.status === 409)!.text).code).toBe('VERSION_CONFLICT');
    const winner = json(replies.find((r) => r.status === 200)!.text).request as {
      decidedBy: string;
    };
    const persisted = await withTenant(f.tenant, async (tx) => ({
      request: (
        await tx.execute(sql`SELECT status, version, decided_by FROM time_off_requests
          WHERE id = ${requestId}::uuid`)
      ).rows,
      history: (
        await tx.execute(sql`SELECT from_status, to_status, actor_user_id
          FROM time_off_request_history WHERE request_id = ${requestId}::uuid`)
      ).rows,
      outbox: (
        await tx.execute(sql`SELECT payload FROM outbox_events WHERE event_type = 'time_off.decided'
          AND payload->>'requestId' = ${requestId}`)
      ).rows,
      audit: (
        await tx.execute(sql`SELECT object_id FROM audit_logs WHERE action = 'time_off.decided'
          AND object_id = ${requestId}::uuid`)
      ).rows,
    }));
    expect(persisted.request).toEqual([
      { status: 'approved', version: 2, decided_by: winner.decidedBy },
    ]);
    expect(persisted.history).toEqual([
      { from_status: 'pending', to_status: 'approved', actor_user_id: winner.decidedBy },
    ]);
    expect(persisted.outbox).toEqual([
      {
        payload: {
          requestId,
          branchId: f.branch,
          userId: f.actors.staff.userId,
          status: 'approved',
        },
      },
    ]);
    expect(persisted.audit).toHaveLength(1);
  });
});
