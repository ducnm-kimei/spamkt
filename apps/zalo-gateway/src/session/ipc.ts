// QR credentials require credentials_saved before listener startup; credentials_refused ends a mismatched login.
// Supervisor ↔ session child messages (ADR 0001): credentials only in their own types, every scope
// at every depth must be the child's own account (invariant 1; a nested scope therefore equals the
// envelope's), errors never carry the rejected message. A send, profile/phone lookup and quota
// reservation are request/reply pairs correlated by `requestId` (PendingRequests). A child never calls the
// provider before the supervisor acknowledged its reservation as `recorded` (durably stored, h1);
// past the ±MAX_QUOTA_SKEW_MS check the supervisor records it at max(at, its now) (reservationTime).
// A send whose result does not come in time is an ambiguous outcome: never retried (the queue
// runs it once, `unknown` is non-retryable); a late result still completes the row (`late`).
import { randomUUID } from 'node:crypto';
import {
  E164_PHONE_PATTERN,
  accountScopeSchema,
  externalIdSchema,
  phoneLookupRequestSchema,
  phoneLookupResultSchema,
  sendCommandSchema,
  sendResultSchema,
  sessionStatusSchema,
  utcTimestampSchema,
  zaloProfileAnswerSchema,
  zaloProfileRequestSchema,
} from '@spamkt/shared';
import { z } from 'zod';
import {
  CONTACT_GLOBAL_ID,
  CONTACT_ID,
  CONTACT_MEMBER_COUNT_MAX,
  CONTACT_NAME_MAX,
  ALIAS_MAX_PAGES,
  ALIAS_PAGE_SIZE,
  FRIEND_MAX_PAGES,
  FRIEND_PAGE_SIZE,
  GROUP_MAX,
  type ContactSnapshot,
} from '../channel/contacts.js';
import { syncPartitionSchema, SKIP_KEY } from '../channel/sync-convert.js';
import { syncDiagSchema } from '../channel/sync-diag.js';
import { type QuotaKind, quotaKindSchema, quotaSnapshotSchema } from '../channel/send-limits.js';
import { scopeId } from '../config.js';
import { credentialsSchema } from './credentials-schema.js';

const scope = { tenantId: scopeId, channelAccountId: scopeId };

/** Stable reasons a phone sync fails (constants only; the SDK's text never crosses the IPC). */
export const SYNC_FAILURE_CODES = [
  'not_connected',
  'busy',
  'sync_messages_failed',
  'sync_unsupported',
  'sync_incompatible',
  'sync_refused',
  'sync_sdk_failed',
  'sync_ingest_failed',
] as const;
export type SyncFailureCode = (typeof SYNC_FAILURE_CODES)[number];
export type IpcScope = { readonly tenantId: string; readonly channelAccountId: string };
/** A request's correlation id: a UUID, lowercased like a scope. */
const requestId = scopeId;
/** The supervisor's authenticated-session generation a phone lookup is bound to (S11-01b). */
const generation = z.int().positive();

/**
 * Base64 of a QR PNG (zca-js QRCodeGenerated `image`): never logged or persisted. The spike did not
 * measure it, so the bound is wide; the owner checklist (j2) records the real size.
 */
export const MAX_QR_IMAGE_CHARS = 256 * 1024;
/** A QR the child reports must expire within this; zca-js renews it itself (QRCodeExpired). */
export const MAX_QR_TTL_MS = 5 * 60 * 1000;
// The PNG signature, then base64 only.
const qrImage = z
  .string()
  .max(MAX_QR_IMAGE_CHARS)
  .regex(/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/);

const contactName = z
  .string()
  .min(1)
  .refine((v) => !v.includes('\u0000') && v.trim() === v && [...v].length <= CONTACT_NAME_MAX)
  .nullable();
const contactId = z.string().regex(CONTACT_ID);
const contactUser = z.strictObject({
  kind: z.literal('user'),
  externalId: contactId,
  displayName: contactName,
  aliasName: contactName.optional(),
  globalId: z.string().regex(CONTACT_GLOBAL_ID).nullable(),
  isFriend: z.boolean(),
  accountStatus: z.int().min(0).max(32_767).optional(),
  phone: z.string().regex(E164_PHONE_PATTERN).optional(),
  avatarUrl: z.string().max(2000).nullable(),
});
const contactGroup = z.strictObject({
  kind: z.literal('group'),
  externalId: contactId,
  displayName: contactName,
  memberCount: z.int().nonnegative().max(CONTACT_MEMBER_COUNT_MAX).nullable(),
  avatarUrl: z.string().max(2000).nullable(),
});
export const contactSnapshotSchema = z.strictObject({
  users: z
    .array(contactUser)
    .max(FRIEND_MAX_PAGES * FRIEND_PAGE_SIZE + ALIAS_MAX_PAGES * ALIAS_PAGE_SIZE),
  groups: z.array(contactGroup).max(GROUP_MAX),
  usersComplete: z.boolean(),
  aliasesIncomplete: z.literal(true).optional(),
  groupsComplete: z.boolean(),
  dropped: z.int().nonnegative(),
}) satisfies z.ZodType<ContactSnapshot>;
export const contactsResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), snapshot: contactSnapshotSchema }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['not_connected', 'busy', 'contacts_failed']),
  }),
]);
export type ContactsResult = z.infer<typeof contactsResultSchema>;
/** S15-15d: one group's history pulled through the durable ingress; only its item count returns. */
export const groupHistoryResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), count: z.int().nonnegative() }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['not_connected', 'busy', 'group_history_failed']),
  }),
]);
export type GroupHistoryResult = z.infer<typeof groupHistoryResultSchema>;
/** Phone sync of 1-1/group conversations (zca-js `syncMessages`): counts only, never content. */
export const syncMessagesResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    conversations: z.int().nonnegative(),
    messages: z.int().nonnegative(),
    ingested: z.int().nonnegative(),
    skipped: z.int().nonnegative(),
    errors: z.int().nonnegative(),
    types: z.record(z.string().max(32), z.int().nonnegative()),
    diag: syncDiagSchema.optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(SYNC_FAILURE_CODES),
    sdkCode: z.int().min(-1_000_000).max(1_000_000).optional(),
    diag: syncDiagSchema.optional(),
  }),
]);
export type SyncMessagesResult = z.infer<typeof syncMessagesResultSchema>;

/** Supervisor → child. `start` comes first: saved credentials, or null to log in by QR. */
export const supervisorMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('start'),
    ...scope,
    account: accountScopeSchema.extend({ kind: z.literal('zalo_personal') }), // as config.ts
    credentials: credentialsSchema.nullable(),
    /**
     * The persisted quota windows to restore (null: none yet). The supervisor checks what it stored
     * with parseQuotaSnapshot() BEFORE spawning: a malformed one blocks the account (fail-closed,
     * #109) and is never respawned in a loop (h2). So a malformed one here is a programming error.
     */
    quota: quotaSnapshotSchema.nullable(),
  }),
  z.strictObject({ type: z.literal('send'), ...scope, requestId, command: sendCommandSchema }),
  // A portal verification code (S11-04b): answered by `send_result` keyed by `requestId`. The code
  // and uid live only in this message: never logged, never in an error.
  z.strictObject({
    type: z.literal('verify_send'),
    ...scope,
    requestId,
    uid: externalIdSchema,
    code: z.string().regex(/^\d{6}$/),
  }),
  z.strictObject({
    type: z.literal('profile_request'),
    ...scope,
    requestId,
    uid: zaloProfileRequestSchema.shape.uid,
  }),
  z.strictObject({
    type: z.literal('lookup_request'),
    ...scope,
    requestId,
    phone: phoneLookupRequestSchema.shape.phone,
    generation,
    /** Epoch ms: past it the child answers `timeout` without a quota slot or provider call. */
    notAfter: z.int().positive(),
  }),
  z.strictObject({ type: z.literal('contacts_sync'), ...scope, requestId }),
  z.strictObject({ type: z.literal('group_history'), ...scope, requestId, groupId: contactId }),
  z.strictObject({
    type: z.literal('sync_messages'),
    ...scope,
    requestId,
    days: z.int().min(1).max(30),
    /** false: count and classify only, store nothing. */
    ingest: z.boolean(),
    /** Conversations an earlier attempt already stored. */
    skip: z.array(syncPartitionSchema).max(50_000).optional(),
  }),
  // `recorded`: stored durably, the call may start; `unavailable`: not stored, it must not start.
  z.strictObject({
    type: z.literal('quota_ack'),
    ...scope,
    requestId,
    kind: quotaKindSchema,
    outcome: z.enum(['recorded', 'unavailable']),
  }),
  z.strictObject({ type: z.literal('credentials_saved'), ...scope }),
  z.strictObject({
    type: z.literal('credentials_refused'),
    ...scope,
    reason: z.literal('account_mismatch'),
  }),
  z.strictObject({ type: z.literal('stop'), ...scope }),
]);
export type SupervisorMessage = z.infer<typeof supervisorMessageSchema>;

/** Child → supervisor. `credentials`: new login info (QR scanned) for the supervisor to store. */
export const childMessageSchema = z.discriminatedUnion('type', [
  // The envelope is strict; the shared `status` schema is not: its extra keys (e.g. `type` of a
  // forwarded SessionStatusEvent) are stripped, never a reason to drop a taken_over/blocked alert
  // (invariant 4). `streamed`: the child also appended it to the account stream for the core
  // (S2-21a), so the supervisor writes its own verdict only for an end the stream does not show.
  z.strictObject({
    type: z.literal('status'),
    ...scope,
    status: sessionStatusSchema,
    streamed: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('credentials'),
    ...scope,
    credentials: credentialsSchema,
    selfUid: externalIdSchema,
    displayName: z.string().min(1).max(200).nullable(),
  }),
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
  // Asks to count a provider call of `kind` about to start; `at` (the child's wall clock, epoch ms,
  // the call's latest start) is checked against the supervisor's clock (reservationTime), which
  // gives max(at, its now) to record: never earlier than either clock.
  z.strictObject({
    type: z.literal('quota_request'),
    ...scope,
    requestId,
    kind: quotaKindSchema,
    at: z.int().nonnegative(),
  }),
  z.strictObject({ type: z.literal('send_result'), ...scope, requestId, result: sendResultSchema }),
  z.strictObject({
    type: z.literal('profile_result'),
    ...scope,
    requestId,
    reply: zaloProfileAnswerSchema,
  }),
  z.strictObject({
    type: z.literal('lookup_result'),
    ...scope,
    requestId,
    generation,
    result: phoneLookupResultSchema,
  }),
  z.strictObject({
    type: z.literal('contacts_result'),
    ...scope,
    requestId,
    result: contactsResultSchema,
  }),
  z.strictObject({
    type: z.literal('group_history_result'),
    ...scope,
    requestId,
    result: groupHistoryResultSchema,
  }),
  // One stored request of a running sync (same requestId as the command).
  z.strictObject({
    type: z.literal('sync_progress'),
    ...scope,
    requestId,
    partitions: z.array(syncPartitionSchema).max(100),
    done: z.int().nonnegative(),
    total: z.int().nonnegative(),
    messages: z.int().nonnegative(),
    /** Skipped messages by reason (sync-convert.ts): codes and counts only. */
    skips: z.record(z.string().regex(SKIP_KEY), z.int().nonnegative()).optional(),
  }),
  z.strictObject({
    type: z.literal('sync_messages_result'),
    ...scope,
    requestId,
    result: syncMessagesResultSchema,
  }),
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
      | 'IPC_TOO_MANY_PENDING'
      | 'IPC_TIMEOUT' // no reply within the wait's deadline (the request is dropped)
      | 'IPC_DROPPED', // the request was given up (drop, dropAll) before its reply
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

export type QuotaRequest = Extract<ChildMessage, { type: 'quota_request' }>;
/** How far a quota request's `at` may be from the supervisor's clock. */
export const MAX_QUOTA_SKEW_MS = 60_000;

/**
 * Supervisor side: the time to record a reservation at, max(at, now) (#118), so a stale or skewed
 * child clock never puts it in the past and a child slightly ahead (its `at` is the call's latest
 * start) never sees the slot expire before the call; or null when `at` is more than
 * MAX_QUOTA_SKEW_MS away from `now`: answer `unavailable`, the call must not start.
 */
export const reservationTime = (request: QuotaRequest, now: number): number | null =>
  Math.abs(request.at - now) <= MAX_QUOTA_SKEW_MS ? Math.max(request.at, now) : null;

/** The reply a request awaits: its type and what it must echo (the send's row, the quota kind). */
export type AwaitedReply =
  | { readonly type: 'send_result'; readonly externalMessageId: string }
  | { readonly type: 'profile_result' }
  | { readonly type: 'lookup_result'; readonly generation: number; readonly phone: string }
  | { readonly type: 'contacts_result' }
  | { readonly type: 'group_history_result' }
  | { readonly type: 'sync_messages_result' }
  | { readonly type: 'quota_ack'; readonly kind: QuotaKind };
type Reply =
  | Extract<
      ChildMessage,
      {
        type:
          | 'send_result'
          | 'profile_result'
          | 'lookup_result'
          | 'contacts_result'
          | 'group_history_result'
          | 'sync_messages_result';
      }
    >
  | Extract<SupervisorMessage, { type: 'quota_ack' }>;

/** Requests one side may have open at once (sends wait in the queue, not here). */
export const MAX_PENDING_REQUESTS = 1_000;
/** Dropped sends whose late result is still taken (`late`): the newest ones, for this long. */
export const MAX_LATE_SENDS = 1_000;
export const LATE_SEND_TTL_MS = 15 * 60 * 1000;

const replyKey = (r: AwaitedReply) =>
  r.type === 'send_result'
    ? `send_result:${r.externalMessageId.toLowerCase()}`
    : r.type === 'quota_ack'
      ? `quota_ack:${r.kind}`
      : r.type === 'lookup_result'
        ? `lookup_result:${r.generation}:${r.phone}` // in memory only, never logged
        : r.type;

/** The timers a wait runs on: setTimeout by default (the lifecycle's Scheduler fits). */
export interface IpcTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
const systemTimers: IpcTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
type Waiter = { resolve: (reply: Reply) => void; reject: (err: IpcError) => void; timer: unknown };

/**
 * Open requests by `requestId`: the supervisor's sends/profiles, a child's quota requests. A
 * reply settles only the request it names, with the reply type and echo that request awaits.
 * `wait` also owns the caller's resolver and deadline (#118): one place settles, drops and times
 * out, so no timer outlives its request and no timeout fires after the reply. `now` is monotonic
 * (performance.now by default): a wall-clock step never expires a late-send tombstone early.
 */
export class PendingRequests {
  readonly #open = new Map<string, string>();
  /** Dropped sends, oldest first: requestId → [reply key, dropped at]. */
  readonly #dropped = new Map<string, readonly [string, number]>();
  readonly #waiters = new Map<string, Waiter>();
  readonly #now: () => number;
  readonly #timers: IpcTimers;

  constructor(now: () => number = () => performance.now(), timers: IpcTimers = systemTimers) {
    this.#now = now;
    this.#timers = timers;
  }

  /**
   * Opens a request (as `open`) and waits for its reply: `reply` resolves with the reply `settle`
   * took, or rejects IPC_TIMEOUT after `timeoutMs` (then dropped, as `drop`) or IPC_DROPPED. The
   * promise is observed: ignoring it never raises unhandledRejection.
   */
  wait(
    awaited: AwaitedReply,
    timeoutMs: number,
    id?: string,
  ): { id: string; reply: Promise<Reply> } {
    const key = this.open(awaited, id);
    const reply = new Promise<Reply>((resolve, reject) => {
      const timer = this.#timers.setTimeout(() => this.#give(key, 'IPC_TIMEOUT'), timeoutMs);
      this.#waiters.set(key, { resolve, reject, timer });
    });
    reply.catch(() => undefined);
    return { id: key, reply };
  }

  /** Drops every open request (shutdown); returns how many. */
  dropAll(): number {
    const ids = [...this.#open.keys()];
    for (const id of ids) this.drop(id);
    return ids.length;
  }

  /** Opens a request and returns its id (a fresh UUID by default); an id already open is refused. */
  open(awaited: AwaitedReply, id: string = randomUUID()): string {
    const parsed = requestId.safeParse(id);
    if (!parsed.success) throw new IpcError('IPC_INVALID');
    const key = parsed.data;
    if (this.#open.has(key) || this.#dropped.has(key)) throw new IpcError('IPC_DUPLICATE_REQUEST');
    if (this.#open.size >= MAX_PENDING_REQUESTS) throw new IpcError('IPC_TOO_MANY_PENDING');
    this.#open.set(key, replyKey(awaited));
    return key;
  }

  /**
   * Settles the request `reply` (already parsed) answers: `settled`, or `late` for the result of a
   * send dropped at most LATE_SEND_TTL_MS ago (record its msgId; the row stays never retried). An
   * unknown id, or a reply of another type or echo, throws IPC_UNCORRELATED and leaves every
   * request open: the real reply may still come.
   */
  settle(reply: Reply): 'settled' | 'late' {
    const awaited: AwaitedReply =
      reply.type === 'send_result'
        ? { type: reply.type, externalMessageId: reply.result.externalMessageId }
        : reply.type === 'quota_ack'
          ? { type: reply.type, kind: reply.kind }
          : reply.type === 'lookup_result'
            ? { type: reply.type, generation: reply.generation, phone: reply.result.phone }
            : { type: reply.type };
    const key = replyKey(awaited);
    if (this.#open.get(reply.requestId) === key) {
      this.#open.delete(reply.requestId);
      const waiter = this.#waiters.get(reply.requestId);
      this.#waiters.delete(reply.requestId);
      if (waiter) this.#timers.clearTimeout(waiter.timer);
      waiter?.resolve(reply);
      return 'settled';
    }
    this.#expire();
    if (this.#dropped.get(reply.requestId)?.[0] === key) {
      this.#dropped.delete(reply.requestId);
      return 'late';
    }
    throw new IpcError('IPC_UNCORRELATED');
  }

  /**
   * Gives up on a request (timeout, child gone). A dropped send keeps taking its late result for
   * LATE_SEND_TTL_MS (newest MAX_LATE_SENDS); late profile results and quota acks are uncorrelated.
   */
  drop(id: string): boolean {
    return this.#give(id.toLowerCase(), 'IPC_DROPPED');
  }

  /** Gives up on a request that provably never left (its post threw): no late marker, so the
   * same id may be opened again. Its waiter rejects IPC_DROPPED. */
  forget(id: string): boolean {
    return this.#give(id.toLowerCase(), 'IPC_DROPPED', false);
  }

  #give(key: string, code: 'IPC_TIMEOUT' | 'IPC_DROPPED', marker = true): boolean {
    const waiter = this.#waiters.get(key);
    this.#waiters.delete(key);
    if (waiter) {
      this.#timers.clearTimeout(waiter.timer);
      waiter.reject(new IpcError(code));
    }
    const awaited = this.#open.get(key);
    if (awaited === undefined) return false;
    this.#open.delete(key);
    if (marker && awaited.startsWith('send_result:')) {
      this.#expire();
      this.#dropped.set(key, [awaited, this.#now()]);
      const oldest = this.#dropped.keys().next();
      if (this.#dropped.size > MAX_LATE_SENDS && !oldest.done) this.#dropped.delete(oldest.value);
    }
    return true;
  }

  get size(): number {
    return this.#open.size;
  }

  #expire(): void {
    const cutoff = this.#now() - LATE_SEND_TTL_MS;
    for (const [id, [, at]] of this.#dropped) {
      if (at > cutoff) break;
      this.#dropped.delete(id);
    }
  }
}

/** Answers kept for re-delivered requests: the newest ones, for this long. */
export const MAX_ANSWERED_REQUESTS = 1_000;
export const ANSWERED_TTL_MS = 15 * 60 * 1000;

/**
 * Requests already answered, by `requestId` (a child's sends, h2's supervisor side): a request
 * delivered again within ANSWERED_TTL_MS gets the same answer and is never run twice. Bounded to
 * the newest MAX_ANSWERED_REQUESTS; `now` is monotonic like PendingRequests'.
 */
export class AnsweredRequests<T> {
  readonly #answers = new Map<string, { value: T; at: number }>();
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  get(id: string): T | undefined {
    this.#expire();
    return this.#answers.get(id.toLowerCase())?.value;
  }

  set(id: string, value: T): void {
    const key = id.toLowerCase();
    this.#answers.delete(key); // re-inserted as the newest
    this.#answers.set(key, { value, at: this.#now() });
    this.#expire();
  }

  get size(): number {
    return this.#answers.size;
  }

  /** Oldest first: over the bound or past the TTL. */
  #expire(): void {
    const now = this.#now();
    for (const [key, { at }] of this.#answers) {
      if (this.#answers.size <= MAX_ANSWERED_REQUESTS && now - at < ANSWERED_TTL_MS) break;
      this.#answers.delete(key);
    }
  }
}
