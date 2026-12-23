// S7-08b/c; fast paths for campaign source events. Tick reconciliation uses the same enrollment
// functions so both paths share tenant isolation, eligibility, running history and lock rules.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { NEW_CUSTOMER_SOURCES } from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import {
  CUSTOMER_CREATED_EVENT,
  CUSTOMER_EVENT_VERSION,
  customerCreatedEventSchema,
} from '../customer/customer-events.js';
import {
  PACKAGE_EXPIRING_EVENT,
  PACKAGE_EXPIRING_VERSION,
  packageExpiringEventSchema,
  type PackageExpiringEvent,
} from '../customer/packages/customer-package-events.js';
import {
  enrollAppointment,
  enrollNewCustomer,
  enrollPackageExpiring,
} from './campaign-enroll.repository.js';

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
      // Imports never emit; zalo_sync (S15-15e friend sweep) is emitted but is not a new-customer
      // source. Defend direct callers too. The DB source wins below.
      if (!(NEW_CUSTOMER_SOURCES as readonly string[]).includes(String(data.source))) return;
      const campaigns = await withTenant(tenantId, async (tx) => {
        const { rows } = await tx.execute<{
          id: string;
        }>(sql`SELECT c.id::text AS id FROM campaigns c
          WHERE c.status = 'running' AND c.kind IN ('event', 'drip')
            AND c.trigger->>'type' = 'new_customer'
            AND EXISTS (SELECT 1 FROM conversations cv JOIN customers customer
              ON customer.tenant_id = cv.tenant_id AND customer.id = cv.customer_id
                AND NOT customer.provisional
              WHERE cv.tenant_id = c.tenant_id AND cv.channel_account_id = c.channel_account_id
                AND cv.customer_id = ${data.customerId}::uuid AND cv.thread_type = 'user')`);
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

export function createPackageExpiringSubscription(
  now: () => number = Date.now,
): EventSubscription<PackageExpiringEvent> {
  return {
    type: PACKAGE_EXPIRING_EVENT,
    version: PACKAGE_EXPIRING_VERSION,
    schema: packageExpiringEventSchema,
    handle: async ({ tenantId, data }) => {
      const campaigns = await withTenant(tenantId, async (tx) => {
        const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS id FROM campaigns
          WHERE status = 'running' AND kind = 'event'
            AND trigger->>'type' = 'package_expiring'
            AND trigger->>'daysBefore' = ${String(data.daysBefore)}`);
        return rows.map(({ id }) => id);
      });
      const results = await Promise.allSettled(
        campaigns.map((campaignId) =>
          withTenant(tenantId, (tx) =>
            enrollPackageExpiring(tx, campaignId, data.packageId, now()),
          ),
        ),
      );
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  };
}

export const packageExpiringSubscription = createPackageExpiringSubscription();
