// Supervisor ↔ session child messages (ADR 0001). Credentials travel only over the fork IPC channel
// (never argv/env) and only in their own types; the public `status` rejects undeclared keys. Every
// scope a message carries must be the exact tenantId + channelAccountId the child was forked for
// (invariant 1). Errors never carry the rejected message.
import {
  accountScopeSchema,
  sendCommandSchema,
  sendResultSchema,
  sessionStatusSchema,
} from '@spamkt/shared';
import { z } from 'zod';
import { credentialsSchema } from './credentials.js';

const scope = { tenantId: z.uuid(), channelAccountId: z.uuid() };
export type IpcScope = { readonly tenantId: string; readonly channelAccountId: string };

/** Supervisor → child. `start` comes first: saved credentials, or null to log in by QR. */
export const supervisorMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('start'),
    ...scope,
    account: accountScopeSchema,
    credentials: credentialsSchema.nullable(),
  }),
  /** One command from the account's serial send queue (invariant 6). */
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
  // The envelope and every nested object with a scope (account, command, status, result).
  const scoped = [parsed.data, ...Object.values(parsed.data)].filter((v) => v?.tenantId);
  for (const s of scoped as IpcScope[]) {
    if (s.tenantId !== expected.tenantId || s.channelAccountId !== expected.channelAccountId) {
      throw new IpcError('IPC_SCOPE_MISMATCH');
    }
  }
  return parsed.data;
}

/** In the child: a message from the supervisor for the account this child serves. */
export const parseSupervisorMessage = (raw: unknown, expected: IpcScope): SupervisorMessage =>
  parse(supervisorMessageSchema, raw, expected);

/** In the supervisor: a message from the child forked for `expected`. */
export const parseChildMessage = (raw: unknown, expected: IpcScope): ChildMessage =>
  parse(childMessageSchema, raw, expected);
