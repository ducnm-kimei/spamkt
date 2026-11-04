import {
  CHANNEL_ACCOUNT_COMMAND_EVENT,
  type CHANNEL_ACCOUNT_COMMANDS,
  channelAccountCommandSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { DbAccessError, sqlStateOf, type Tx } from '../../platform/db/index.js';

// Must equal the gateway's version: z.literal(1) in apps/zalo-gateway/src/supervisor/commands.ts.
export const CHANNEL_ACCOUNT_COMMAND_VERSION = 1;
export type ChannelAccountCommand = (typeof CHANNEL_ACCOUNT_COMMANDS)[number];
export class ChannelCommandError extends Error {
  readonly code = 'CHANNEL_COMMAND_DB_FAILED';
  override readonly cause: { code: string } | undefined;
  constructor(state: string | undefined) {
    super('CHANNEL_COMMAND_DB_FAILED');
    this.cause = state === undefined ? undefined : { code: state };
  }
}
export async function writeChannelAccountCommand(
  tx: Tx,
  channelAccountId: string,
  command: ChannelAccountCommand,
): Promise<void> {
  const data = channelAccountCommandSchema.parse({ channelAccountId, command });
  try {
    await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${CHANNEL_ACCOUNT_COMMAND_EVENT}, ${CHANNEL_ACCOUNT_COMMAND_VERSION}, ${JSON.stringify(data)}::jsonb)`);
  } catch (error) {
    if (error instanceof DbAccessError) throw error;
    const cause = (error as { cause?: unknown } | null)?.cause;
    if (cause instanceof DbAccessError) throw cause;
    throw new ChannelCommandError(sqlStateOf(error));
  }
}
