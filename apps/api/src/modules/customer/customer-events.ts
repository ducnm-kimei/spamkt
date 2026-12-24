// S7-08a; docs/plan/erd.md decision 51; Q-62 (1a); CLAUDE.md invariants 1, 4, 7.
// Import never emits customer.created; this payload contains only the customer id and source.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';
import { DbAccessError, sqlStateOf, type Tx } from '../../platform/db/index.js';

export const CUSTOMER_CREATED_EVENT = 'customer.created';
export const CUSTOMER_EVENT_VERSION = 1;
// S15-15e: zalo_sync is emitted (audit trail of creation) but the campaign consumer drops it.
// S11-05a: customer_app (portal self-registration) is emitted too and dropped the same way.
export const CUSTOMER_CREATED_SOURCES = [
  'zalo',
  'manual',
  'booking',
  'zalo_sync',
  'customer_app',
] as const;
export const customerCreatedEventSchema = z.strictObject({
  customerId: z.uuid(),
  source: z.enum(CUSTOMER_CREATED_SOURCES),
});

class CustomerEventError extends Error {
  readonly code = 'CUSTOMER_EVENT_DB_FAILED';
  override readonly cause: { code: string } | undefined;
  constructor(state: string | undefined) {
    super('CUSTOMER_EVENT_DB_FAILED');
    this.cause = state === undefined ? undefined : { code: state };
  }
}

export async function writeCustomerCreatedEvent(
  tx: Tx,
  payload: z.input<typeof customerCreatedEventSchema>,
): Promise<void> {
  const checked = customerCreatedEventSchema.parse(payload);
  try {
    await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${uuidv5(`${checked.customerId.toLowerCase()}/created`, uuidv5.URL)},
        current_setting('app.tenant_id')::uuid, ${CUSTOMER_CREATED_EVENT}, ${CUSTOMER_EVENT_VERSION},
        ${JSON.stringify(checked)}::jsonb) ON CONFLICT DO NOTHING`);
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    const cause = (error as { cause?: unknown } | null)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    throw new CustomerEventError(sqlStateOf(error));
  }
}
