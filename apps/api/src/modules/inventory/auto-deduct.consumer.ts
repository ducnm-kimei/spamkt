// S8-12b: an independent consumer of the existing appointment.completed v1 payload.
import { z } from 'zod';
import { withTenant } from '../../platform/db/index.js';
import type { EventSubscription } from '../../platform/outbox/subscriber.js';
import { autoDeductWithRetry } from './auto-deduct.repository.js';

const schema = z.strictObject({
  appointmentId: z.uuid(),
  customerId: z.uuid(),
  serviceId: z.uuid(),
  branchId: z.uuid(),
});
export const inventoryAutoDeductSubscription: EventSubscription<z.infer<typeof schema>> = {
  type: 'appointment.completed',
  version: 1,
  schema,
  handle: async ({ tenantId, data }) => {
    await autoDeductWithRetry((fn) => withTenant(tenantId, fn), data.appointmentId);
  },
};
