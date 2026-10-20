// Supervisor ↔ session child messages (ADR 0001): credentials only in their own types, every scope
// must be the child's own account (invariant 1), errors never carry the rejected message.
import {
  accountScopeSchema,
  sendCommandSchema,
  sendResultSchema,
  sessionStatusSchema,
} from '@spamkt/shared';
import { z } from 'zod';
import { scopeId } from '../config.js';
import { credentialsSchema } from './credentials.js';

const scope = { tenantId: scopeId, channelAccountId: scopeId };
export type IpcScope = { readonly tenantId: string; readonly channelAccountId: string };

/** Supervisor → child. `start` comes first: saved credentials, or null to log in by QR. */
export const supervisorMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('start'),
    ...scope,
    account: accountScopeSchema.extend({ kind: z.literal('zalo_personal') }), // as config.ts
    credentials: credentialsSchema.nullable(),
  }),
  z.strictObject({ type: z.literal('send'), ...scope, command: sendCommandSchema }),
  z.strictObject({ type: z.literal('stop'), ...scope }),
]);
export type SupervisorMessage = z.infer<typeof supervisorMessageSchema>;

/** Child → supervisor. `credentials`: new login info (QR scanned) for the supervisor to store. */
export const childMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status'), ...scope, status: sessionStatusSchema.strict() }),
  z.strictObject({ type: z.literal('credentials'), ...scope, credentials: credentialsSchema }),
  z.strictObject({ type: z.literal('send_result'), ...scope, result: sendResultSchema }),
]);
export type ChildMessage = z.infer<typeof childMessageSchema>;

export class IpcError extends Error {
  override readonly name = 'IpcError';

  constructor(readonly code: 'IPC_INVALID' | 'IPC_SCOPE_MISMATCH') {
    super(`Rejected IPC message: ${code}`);
  }
}

function parse<T extends SupervisorMessage | ChildMessage>(
  schema: z.ZodType<T>,
  raw: unknown,
  expected: IpcScope,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new IpcError('IPC_INVALID');
  // The envelope and every nested object with a scope (account, command, status, result); UUIDs
  // compare and are passed on lowercased, whatever case either side used.
  const scoped = [parsed.data, ...Object.values(parsed.data)].filter((v) => v?.tenantId);
  const tenantId = expected.tenantId.toLowerCase();
  const channelAccountId = expected.channelAccountId.toLowerCase();
  for (const s of scoped as { tenantId: string; channelAccountId: string }[]) {
    if (
      s.tenantId.toLowerCase() !== tenantId ||
      s.channelAccountId.toLowerCase() !== channelAccountId
    ) {
      throw new IpcError('IPC_SCOPE_MISMATCH');
    }
    Object.assign(s, { tenantId, channelAccountId }); // zod's output: a copy, not the raw message
  }
  return parsed.data;
}

export const parseSupervisorMessage = (raw: unknown, expected: IpcScope): SupervisorMessage =>
  parse(supervisorMessageSchema, raw, expected);

export const parseChildMessage = (raw: unknown, expected: IpcScope): ChildMessage =>
  parse(childMessageSchema, raw, expected);
