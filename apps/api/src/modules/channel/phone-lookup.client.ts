// S11-01c: the core's phone lookup (brief §7, invariants 1, 5, 7): for a server-chosen account,
// queued on Redis for the gateway, which answers on a reply key bound to the requestId. No cache.
// The reply holds private identities and a full phone: nothing here logs, and nothing but a fixed
// input error is thrown.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  phoneLookupRequestSchema,
  phoneLookupResultSchema,
  ZALO_LOOKUP_COMMAND_TTL_S,
  ZALO_LOOKUP_WAIT_MS,
  zaloLookupCommandKey,
  zaloLookupReplyKey,
  type PhoneLookupRequest,
  type PhoneLookupResult,
  type ZaloLookupRequest,
} from '@spamkt/shared';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { channelAccounts } from '../../db/schema/index.js';
import { withTenant } from '../../platform/db/index.js';

// Bounded per-call connection, as the profile client.
const GATEWAY_REDIS_OPTIONS = {
  maxRetriesPerRequest: 1,
  commandTimeout: 5000,
  enableOfflineQueue: true,
} as const;
const POLL_MS = 100;

/** From trusted server context only: never ids taken from a client. */
export interface PhoneLookupInput {
  tenantId: string;
  channelAccountId: string;
  phone: string;
}
export interface PhoneLookupReply {
  /** Correlation only. */
  requestId: string;
  result: PhoneLookupResult;
}

/** A fixed code and message: never the input, which holds a phone. */
export class PhoneLookupInputError extends Error {
  override readonly name = 'PhoneLookupInputError';
  readonly code = 'PHONE_LOOKUP_INPUT_INVALID';
  constructor() {
    super('invalid phone lookup input');
  }
}

/** The account may be asked: the tenant's own (RLS), active, running, connected personal Zalo. */
async function eligible({ tenantId, channelAccountId }: PhoneLookupRequest): Promise<boolean> {
  const rows = await withTenant(tenantId, (tx) =>
    tx
      .select({ id: channelAccounts.id })
      .from(channelAccounts)
      .where(
        and(
          eq(channelAccounts.id, channelAccountId),
          eq(channelAccounts.lifecycle, 'active'),
          eq(channelAccounts.kind, 'zalo_personal'),
          eq(channelAccounts.desiredState, 'running'),
          eq(channelAccounts.sessionState, 'connected'),
        ),
      )
      .limit(1),
  );
  return rows.length > 0;
}

/** The gateway's answer if it is valid and for exactly this request, else null. */
function accepted(request: PhoneLookupRequest, value: string): PhoneLookupResult | null {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    // Refused by the schema below; the parse error may quote the reply.
  }
  const parsed = phoneLookupResultSchema.safeParse(raw);
  return parsed.success &&
    parsed.data.tenantId === request.tenantId &&
    parsed.data.channelAccountId === request.channelAccountId &&
    parsed.data.phone === request.phone
    ? parsed.data
    : null;
}

/**
 * One lookup, bounded by `min(waitMs, ZALO_LOOKUP_WAIT_MS)` from entry. Throws only
 * PhoneLookupInputError (before any I/O); no answer or any failure is `failed/timeout`.
 */
export async function requestPhoneLookup(
  redis: Redis,
  input: PhoneLookupInput,
  waitMs: number = ZALO_LOOKUP_WAIT_MS,
): Promise<PhoneLookupReply> {
  const entry = Date.now();
  const parsed = phoneLookupRequestSchema.safeParse(input);
  if (!parsed.success) throw new PhoneLookupInputError();
  const request: PhoneLookupRequest = {
    tenantId: parsed.data.tenantId.toLowerCase(),
    channelAccountId: parsed.data.channelAccountId.toLowerCase(),
    phone: parsed.data.phone,
  };
  const requestId = uuidv7();
  const timedOut: PhoneLookupResult = { ...request, status: 'failed', reason: 'timeout' };
  const gone: PhoneLookupResult = { ...request, status: 'not_connected' };
  if (!Number.isFinite(waitMs) || waitMs <= 0) return { requestId, result: timedOut };
  const deadline = entry + Math.floor(Math.min(waitMs, ZALO_LOOKUP_WAIT_MS));
  const opened: { conn?: Redis } = {};
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  /** The deadline passed: a step that resumes late must not open or use a connection. */
  const over = () => settled || Date.now() >= deadline;

  const run = async (): Promise<PhoneLookupResult> => {
    if (!(await eligible(request))) return gone;
    if (over()) return timedOut;
    const client = redis.duplicate(GATEWAY_REDIS_OPTIONS);
    opened.conn = client;
    client.on('error', () => undefined);
    const command: ZaloLookupRequest = { version: 1, requestId, ...request, notAfter: deadline };
    const key = zaloLookupCommandKey(request.channelAccountId);
    const pushed = await client
      .multi()
      .lpush(key, JSON.stringify(command))
      .expire(key, ZALO_LOOKUP_COMMAND_TTL_S)
      .exec();
    if (!pushed || pushed.some(([error]) => error !== null)) return timedOut;
    const replyKey = zaloLookupReplyKey(request.channelAccountId, requestId);
    while (!over()) {
      const value = await client.getdel(replyKey);
      if (value !== null) {
        const result = accepted(request, value);
        if (!result) return { ...request, status: 'failed', reason: 'malformed_result' };
        // Removed, stopped or disconnected while the gateway was answering: nothing is passed on.
        return (await eligible(request)) ? result : gone;
      }
      await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
    }
    return timedOut;
  };

  try {
    const timeout = new Promise<PhoneLookupResult>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), Math.max(0, deadline - Date.now()));
    });
    return { requestId, result: await Promise.race([run(), timeout]) };
  } catch {
    // Redis or database failure: the error may carry the command, so it goes nowhere.
    return { requestId, result: timedOut };
  } finally {
    settled = true;
    clearTimeout(timer);
    opened.conn?.disconnect();
  }
}

export class PhoneLookupClient {
  readonly #redis: Redis;

  /** `redis` is only the template of each call's own connection. */
  constructor(redis: Redis) {
    this.#redis = redis;
  }

  lookup(input: PhoneLookupInput): Promise<PhoneLookupReply> {
    return requestPhoneLookup(this.#redis, input);
  }
}
