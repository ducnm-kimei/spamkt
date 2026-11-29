// S7-08b/c; fast paths for campaign source events. Tick reconciliation uses the same enrollment
// functions so both paths share tenant isolation, eligibility, running history and lock rules.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import {
  CUSTOMER_CREATED_EVENT,
  CUSTOMER_EVENT_VERSION,
  customerCreatedEventSchema,
} from '../customer/customer-events.js';
import { enrollAppointment, enrollNewCustomer } from './campaign-enroll.repository.js';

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

export function createCustomerCreatedSubscription(
  now: () => number = Date.now,
): EventSubscription<z.infer<typeof customerCreatedEventSchema>> {
  return {
    type: CUSTOMER_CREATED_EVENT,
    version: CUSTOMER_EVENT_VERSION,
    schema: customerCreatedEventSchema,
    handle: async ({ tenantId, data }) => {
      // The schema already excludes imports; defend direct callers too. The DB source wins below.
      if (String(data.source) === 'import') return;
      const campaigns = await withTenant(tenantId, async (tx) => {
        const customer = await tx.execute<{ branchId: string | null }>(sql`
          SELECT primary_branch_id::text AS "branchId" FROM customers WHERE id = ${data.customerId}::uuid`);
        const branchId = customer.rows[0]?.branchId;
        if (branchId === undefined || branchId === null) return [];
        const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM campaigns
          WHERE status = 'running' AND kind IN ('event', 'drip')
            AND trigger->>'type' = 'new_customer' AND branch_id = ${branchId}::uuid`);
        return rows.map(({ id }) => id);
      });
      const results = await Promise.allSettled(
        campaigns.map((campaignId) =>
          withTenant(tenantId, (tx) => enrollNewCustomer(tx, campaignId, data.customerId, now())),
        ),
      );
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  };
}

export const customerCreatedSubscription = createCustomerCreatedSubscription();
