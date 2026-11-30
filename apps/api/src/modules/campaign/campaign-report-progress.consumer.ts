// S7-11c: booking report nudges run after the appointment transaction commits, under tenant RLS.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';

const appointmentPendingSchema = z.strictObject({ appointmentId: z.uuid() });
const appointmentCompletedSchema = z.strictObject({
  appointmentId: z.uuid(),
  customerId: z.uuid(),
  serviceId: z.uuid(),
  branchId: z.uuid(),
});

export function createCampaignBookingProgressSubscriptions(): EventSubscription[] {
  return [
    { type: 'appointment.pending', schema: appointmentPendingSchema },
    { type: 'appointment.completed', schema: appointmentCompletedSchema },
  ].map(({ type, schema }): EventSubscription => ({
    type,
    version: 1,
    schema,
    handle: async ({ tenantId, data }) => {
      const { appointmentId } = schema.parse(data);
      await withTenant(tenantId, async (tx) => {
        const { rows } = await tx.execute<{ campaign: string }>(sql`
          SELECT bl.campaign_id::text AS campaign
          FROM appointments a
          JOIN booking_links bl ON bl.tenant_id = a.tenant_id AND bl.id = a.booking_link_id
          WHERE a.id = ${appointmentId}::uuid AND a.source = 'booking_link'
            AND bl.campaign_id IS NOT NULL`);
        const campaignId = rows[0]?.campaign;
        if (campaignId === undefined) return;
        await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
          VALUES (${uuidv5(`${appointmentId.toLowerCase()}/${type}/campaign-progress`, uuidv5.URL)}::uuid,
            current_setting('app.tenant_id')::uuid, 'campaign.progress', 1,
            ${JSON.stringify({ campaignId })}::jsonb)
          ON CONFLICT DO NOTHING`);
      });
    },
  }));
}

export const campaignBookingProgressSubscriptions = createCampaignBookingProgressSubscriptions();
