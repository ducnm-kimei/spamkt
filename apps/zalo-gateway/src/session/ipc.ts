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

/**
 * Checks, at every depth, that each `tenantId`/`channelAccountId` key is the child's own account
 * (invariant 1), and lowercases them in place. `value` is zod's output (a copy, not the raw
 * message). `credentials` is opaque zca data, not a scope, and is skipped.
 */
export function assertIpcScope(value: unknown, expected: IpcScope): void {
  const want = {
    tenantId: expected.tenantId.toLowerCase(),
    channelAccountId: expected.channelAccountId.toLowerCase(),
  };
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const record = node as Record<string, unknown>;
    for (const [key, child] of Object.entries(record)) {
      if (key === 'tenantId' || key === 'channelAccountId') {
        if (typeof child !== 'string' || child.toLowerCase() !== want[key]) {
          throw new IpcError('IPC_SCOPE_MISMATCH');
        }
        record[key] = want[key];
      } else if (key !== 'credentials') {
        visit(child);
      }
    }
  };
  visit(value);
}

function parse<T extends SupervisorMessage | ChildMessage>(
  schema: z.ZodType<T>,
  raw: unknown,
  expected: IpcScope,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new IpcError('IPC_INVALID');
  assertIpcScope(parsed.data, expected);
  return parsed.data;
}

export const parseSupervisorMessage = (raw: unknown, expected: IpcScope): SupervisorMessage =>
  parse(supervisorMessageSchema, raw, expected);

export const parseChildMessage = (raw: unknown, expected: IpcScope): ChildMessage =>
  parse(childMessageSchema, raw, expected);
