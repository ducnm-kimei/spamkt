// S7-08b; fast path for appointment_completed campaign enrollment. The tick reconcile is the durable
// companion; both paths call enrollAppointment and therefore share the same tenant and lock rules.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import { enrollAppointment } from './campaign-enroll.repository.js';

const appointmentCompletedSchema = z.strictObject({
  appointmentId: z.uuid(),
  customerId: z.uuid(),
  serviceId: z.uuid(),
  branchId: z.uuid(),
});

export function createAppointmentCompletedSubscription(
  now: () => number = Date.now,
): EventSubscription<z.infer<typeof appointmentCompletedSchema>> {
  return {
    type: 'appointment.completed',
    version: 1,
    schema: appointmentCompletedSchema,
    handle: async ({ tenantId, data }) => {
      const campaigns = await withTenant(tenantId, async (tx) => {
        const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM campaigns
          WHERE status = 'running' AND kind IN ('event', 'drip')
            AND trigger->>'type' = 'appointment_completed' AND branch_id = ${data.branchId}::uuid`);
        return rows.map(({ id }) => id);
      });
      const results = await Promise.allSettled(
        campaigns.map((campaignId) =>
          withTenant(tenantId, (tx) =>
            enrollAppointment(tx, campaignId, data.appointmentId, now()),
          ),
        ),
      );
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  };
}

export const appointmentCompletedSubscription = createAppointmentCompletedSubscription();
