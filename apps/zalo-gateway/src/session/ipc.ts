// Supervisor ↔ session child messages (ADR 0001): credentials only in their own types, every scope
// at every depth must be the child's own account (invariant 1; a nested scope therefore equals the
// envelope's), errors never carry the rejected message. A send and a quota reservation are
// request/reply pairs correlated by `requestId` (PendingRequests). A child never calls the
// provider before the supervisor acknowledged its reservation as `recorded` (durably stored, h1).
import { randomUUID } from 'node:crypto';
import {
  accountScopeSchema,
  sendCommandSchema,
  sendResultSchema,
  sessionStatusSchema,
  utcTimestampSchema,
} from '@spamkt/shared';
import { z } from 'zod';
import { type QuotaKind, quotaKindSchema, quotaSnapshotSchema } from '../channel/send-limits.js';
import { scopeId } from '../config.js';
import { credentialsSchema } from './credentials-schema.js';

const scope = { tenantId: scopeId, channelAccountId: scopeId };
export type IpcScope = { readonly tenantId: string; readonly channelAccountId: string };
/** A request's correlation id: a UUID, lowercased like a scope. */
const requestId = scopeId;

/** Base64 of a QR PNG (zca-js QRCodeGenerated `image`, a few KiB): never logged or persisted. */
export const MAX_QR_IMAGE_CHARS = 32 * 1024;
/** A QR the child reports must expire within this; zca-js renews it itself (QRCodeExpired). */
export const MAX_QR_TTL_MS = 5 * 60 * 1000;
// The PNG signature, then base64 only.
const qrImage = z
  .string()
  .max(MAX_QR_IMAGE_CHARS)
  .regex(/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/);

/** Supervisor → child. `start` comes first: saved credentials, or null to log in by QR. */
export const supervisorMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('start'),
    ...scope,
    account: accountScopeSchema.extend({ kind: z.literal('zalo_personal') }), // as config.ts
    credentials: credentialsSchema.nullable(),
    /** The persisted quota windows to restore (null: none yet), see createSendWindows. */
    quota: quotaSnapshotSchema.nullable(),
  }),
  z.strictObject({ type: z.literal('send'), ...scope, requestId, command: sendCommandSchema }),
  // `recorded`: stored durably, the call may start; `unavailable`: not stored, it must not start.
  z.strictObject({
    type: z.literal('quota_ack'),
    ...scope,
    requestId,
    kind: quotaKindSchema,
    outcome: z.enum(['recorded', 'unavailable']),
  }),
  z.strictObject({ type: z.literal('stop'), ...scope }),
]);
export type SupervisorMessage = z.infer<typeof supervisorMessageSchema>;

/** Child → supervisor. `credentials`: new login info (QR scanned) for the supervisor to store. */
export const childMessageSchema = z.discriminatedUnion('type', [
  // The envelope is strict; the shared `status` schema is not: its extra keys (e.g. `type` of a
  // forwarded SessionStatusEvent) are stripped, never a reason to drop a taken_over/blocked alert
  // (invariant 4).
  z.strictObject({ type: z.literal('status'), ...scope, status: sessionStatusSchema }),
  z.strictObject({ type: z.literal('credentials'), ...scope, credentials: credentialsSchema }),
  // A login QR for the account's owner (dev QR page, S0-10i), and its end.
  z.strictObject({
    type: z.literal('qr'),
    ...scope,
    image: qrImage,
    expiresAt: utcTimestampSchema,
  }),
  z.strictObject({
    type: z.literal('qr_cleared'),
    ...scope,
    reason: z.enum(['expired', 'scanned', 'declined']),
  }),
  // Asks to count a provider call of `kind` starting at `at` (wall clock, epoch ms).
  z.strictObject({
    type: z.literal('quota_request'),
    ...scope,
    requestId,
    kind: quotaKindSchema,
    at: z.int().nonnegative(),
  }),
  z.strictObject({ type: z.literal('send_result'), ...scope, requestId, result: sendResultSchema }),
]);
export type ChildMessage = z.infer<typeof childMessageSchema>;

export class IpcError extends Error {
  override readonly name = 'IpcError';

  constructor(
    readonly code:
      | 'IPC_INVALID'
      | 'IPC_SCOPE_MISMATCH'
      | 'IPC_QR_EXPIRED'
      | 'IPC_UNCORRELATED'
      | 'IPC_DUPLICATE_REQUEST'
      | 'IPC_TOO_MANY_PENDING',
  ) {
    super(`Rejected IPC message: ${code}`);
  }
}

/**
 * Checks, at every depth, that each `tenantId`/`channelAccountId` key is the child's own account
 * (invariant 1), and lowercases them in place. `value` is zod's output (a copy, not the raw
 * message). Only the top-level `credentials` payload (opaque zca data, not a scope) of a `start`
 * or `credentials` message is skipped; a `credentials` key anywhere else is checked.
 */
export function assertIpcScope(value: unknown, expected: IpcScope): void {
  const want = {
    tenantId: expected.tenantId.toLowerCase(),
    channelAccountId: expected.channelAccountId.toLowerCase(),
  };
  const visit = (node: unknown, top: boolean): void => {
    if (typeof node !== 'object' || node === null) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, false);
      return;
    }
    const record = node as Record<string, unknown>;
    const opaque = top && (record.type === 'start' || record.type === 'credentials');
    for (const [key, child] of Object.entries(record)) {
      if (key === 'tenantId' || key === 'channelAccountId') {
        if (typeof child !== 'string' || child.toLowerCase() !== want[key]) {
          throw new IpcError('IPC_SCOPE_MISMATCH');
        }
        record[key] = want[key];
      } else if (!(opaque && key === 'credentials')) {
        visit(child, false);
      }
    }
  };
  visit(value, true);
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

/** `now` (epoch ms): a `qr` already expired, or valid longer than MAX_QR_TTL_MS, is refused. */
export function parseChildMessage(
  raw: unknown,
  expected: IpcScope,
  now = Date.now(),
): ChildMessage {
  const message = parse(childMessageSchema, raw, expected);
  if (message.type === 'qr') {
    const left = Date.parse(message.expiresAt) - now;
    if (!(left > 0 && left <= MAX_QR_TTL_MS)) throw new IpcError('IPC_QR_EXPIRED');
  }
  return message;
}

/** The reply a request awaits: its type and what it must echo (the send's row, the quota kind). */
export type AwaitedReply =
  | { readonly type: 'send_result'; readonly externalMessageId: string }
  | { readonly type: 'quota_ack'; readonly kind: QuotaKind };
type Reply =
  | Extract<ChildMessage, { type: 'send_result' }>
  | Extract<SupervisorMessage, { type: 'quota_ack' }>;

/** Requests one side may have open at once (sends wait in the queue, not here). */
export const MAX_PENDING_REQUESTS = 1_000;

const replyKey = (r: AwaitedReply) =>
  r.type === 'send_result'
    ? `send_result:${r.externalMessageId.toLowerCase()}`
    : `quota_ack:${r.kind}`;

/**
 * Open requests of one side, by `requestId`: the supervisor's sends, a child's quota requests. A
 * reply settles only the request it names, with the reply type and echo that request awaits.
 */
export class PendingRequests {
  readonly #open = new Map<string, string>();

  /** Opens a request and returns its id (fresh by default); an id already open is refused. */
  open(awaited: AwaitedReply, id: string = randomUUID()): string {
    const key = id.toLowerCase();
    if (this.#open.has(key)) throw new IpcError('IPC_DUPLICATE_REQUEST');
    if (this.#open.size >= MAX_PENDING_REQUESTS) throw new IpcError('IPC_TOO_MANY_PENDING');
    this.#open.set(key, replyKey(awaited));
    return key;
  }

  /**
   * Settles the request `reply` (already parsed) answers. An unknown id, or a reply of another type
   * or echo, throws IPC_UNCORRELATED and leaves every request open: the real reply may still come.
   */
  settle(reply: Reply): void {
    const awaited: AwaitedReply =
      reply.type === 'send_result'
        ? { type: reply.type, externalMessageId: reply.result.externalMessageId }
        : { type: reply.type, kind: reply.kind };
    if (this.#open.get(reply.requestId) !== replyKey(awaited)) {
      throw new IpcError('IPC_UNCORRELATED');
    }
    this.#open.delete(reply.requestId);
  }

  /** Gives up on a request (timeout, child gone): a late reply to it is then uncorrelated. */
  drop(id: string): boolean {
    return this.#open.delete(id.toLowerCase());
  }

  get size(): number {
    return this.#open.size;
  }
}
