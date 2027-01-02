// S36-05b: what the call suites share on top of bookingWorld: an empty queue, staff on duty, the
// clock (a call is made older, nothing sleeps) and the timeout job as the production worker has it.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import type { BookingWorld } from '../portal/portal-booking.fixture.js';
import type { PortalActor } from '../portal/portal.fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

/** Closes every open call and pending callback of tenants A and B; nobody is on duty after it. */
export async function clearCalls({ f }: BookingWorld): Promise<void> {
  for (const tenantId of [f.ta, f.tb]) {
    await asOwnerTenant(tenantId, async (client) => {
      await client.query(`UPDATE calls SET ended_at = now(), status = CASE status
          WHEN 'active' THEN 'ended' WHEN 'callback' THEN 'callback' ELSE 'cancelled' END
        WHERE ended_at IS NULL`);
      await client.query('DELETE FROM call_duty');
    });
  }
}

/** Puts staff of tenant A on duty for `minutes` more (negative: their duty is over). */
export async function onDuty(
  { f }: BookingWorld,
  keys: readonly PortalActor[],
  minutes = 60,
): Promise<void> {
  await withTenant(f.ta, async (tx) => {
    for (const key of keys) {
      await tx.execute(sql`INSERT INTO call_duty (tenant_id, user_id, on_until)
        VALUES (${f.ta}::uuid, ${f.actors[key].userId}::uuid,
          now() + make_interval(mins => ${minutes}::int))
        ON CONFLICT (tenant_id, user_id) DO UPDATE SET on_until = EXCLUDED.on_until,
          updated_at = now()`);
    }
  });
}

/** The call was made `seconds` ago, and has been ringing since then if it rings. */
export const ageCall = (tenantId: string, id: string, seconds: number) =>
  asOwnerTenant(tenantId, (client) =>
    client.query(
      `UPDATE calls SET created_at = now() - make_interval(secs => $2::int), ringing_at =
        CASE WHEN status = 'ringing' THEN now() - make_interval(secs => $2::int) END WHERE id = $1`,
      [id, seconds],
    ),
  );

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}

/** Runs call.ring_timeout once; the delay it asked for, or null when it finished. */
export async function runRingTimeout(tenantId: string, callId: string): Promise<number | null> {
  const handlers = WORKER_REGISTRATIONS.find((r) => r.queue === 'reminder')?.handlers;
  const runner = handlers?.['call.ring_timeout']?.[1] as JobRunner | undefined;
  if (runner === undefined) throw new Error('call.ring_timeout is not registered');
  try {
    await runner.run(
      { callId },
      {
        tenantId,
        jobId: uuidv7(),
        inTenant: (fn) => withTenant(tenantId, fn),
        delay: async (ms) => {
          throw new Delayed(ms);
        },
        rateLimit: async () => {
          throw new Error('UNEXPECTED_RATE_LIMIT');
        },
      },
    );
  } catch (error) {
    if (error instanceof Delayed) return error.ms;
    throw error;
  }
  return null;
}
