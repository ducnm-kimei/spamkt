// call.changed: ids and a status only; written in the transaction that changed the call.
import { CALL_STATUSES, type CallStatus } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';

export const CALL_CHANGED_EVENT = 'call.changed';
export const CALL_EVENT_VERSION = 1;
export const callChangedEventSchema = z.strictObject({
  callId: z.uuid(),
  status: z.enum(CALL_STATUSES),
});

export async function writeCallChanged(tx: Tx, callId: string, status: CallStatus): Promise<void> {
  const payload = callChangedEventSchema.parse({ callId, status });
  await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${CALL_CHANGED_EVENT},
      ${CALL_EVENT_VERSION}, ${JSON.stringify(payload)}::jsonb)`);
}
