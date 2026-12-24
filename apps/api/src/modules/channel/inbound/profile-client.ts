// Profile I/O only, outside the ingest transaction; failures never prevent message ingestion.
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import {
  ZALO_PROFILE_COMMAND_TTL_S,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
  zaloProfileAnswerSchema,
  type ZaloProfileAnswer,
  type ZaloProfileReply,
} from '@spamkt/shared';
import { withTenant } from '../../../platform/db/index.js';
import type { IngestHandlers, ProfileHint } from './ingest.js';
import type { StreamRecord } from './stream-record.js';

// Same bounded per-call connection as the send client, without importing the send-only boundary.
const GATEWAY_REDIS_OPTIONS = {
  maxRetriesPerRequest: 1,
  commandTimeout: 5000,
  enableOfflineQueue: true,
} as const;
export async function requestZaloProfile(
  redis: Redis,
  input: { tenantId: string; channelAccountId: string; uid: string },
  waitMs: number,
): Promise<ZaloProfileReply | null> {
  const answer = await askGateway(redis, input, waitMs);
  return answer?.status === 'batch' ? null : answer;
}

/** S29-01: one gateway call for 2..50 uids of one account: a batch answer or an error. */
export async function requestZaloProfiles(
  redis: Redis,
  input: { tenantId: string; channelAccountId: string; uids: string[] },
  waitMs: number,
): Promise<ZaloProfileAnswer | null> {
  const { uids, ...scope } = input;
  return askGateway(redis, { ...scope, uid: uids }, waitMs);
}

async function askGateway(
  redis: Redis,
  input: { tenantId: string; channelAccountId: string; uid: string | string[] },
  waitMs: number,
): Promise<ZaloProfileAnswer | null> {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return null;
  let conn: Redis | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const request = zaloProfileRequestSchema.parse({
      version: 1,
      requestId: uuidv7(),
      ...input,
      notAfter: Date.now() + Math.floor(waitMs),
    });
    const client = redis.duplicate(GATEWAY_REDIS_OPTIONS);
    conn = client;
    client.on('error', () => undefined);
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, request.notAfter - Date.now())).unref();
    });
    const poll = async (): Promise<ZaloProfileAnswer | null> => {
      const key = zaloProfileCommandKey(input.channelAccountId);
      const pushed = await client
        .multi()
        .lpush(key, JSON.stringify(request))
        .expire(key, ZALO_PROFILE_COMMAND_TTL_S)
        .exec();
      if (!pushed || pushed.some(([error]) => error !== null)) return null;
      while (Date.now() < request.notAfter) {
        const value = await client.getdel(
          zaloProfileReplyKey(input.channelAccountId, request.requestId),
        );
        if (value !== null)
          return zaloProfileAnswerSchema.safeParse(JSON.parse(value)).data ?? null;
        await sleep(Math.min(100, Math.max(0, request.notAfter - Date.now())));
      }
      return null;
    };
    return await Promise.race([poll(), timeout]);
  } catch {
    // Timeout, malformed reply or Redis failure: leave a durable lookup to the caller.
  } finally {
    clearTimeout(timer);
    conn?.disconnect();
  }
  return null;
}

export function createProfileHint(redis: Redis, waitMs: number) {
  return async (
    record: StreamRecord,
    event: Parameters<NonNullable<IngestHandlers['message']>>[2],
  ): Promise<ProfileHint | null> => {
    if (!(waitMs > 0) || event.threadType !== 'user' || event.origin !== 'customer') return null;
    const known = await withTenant(record.tenantId, (tx) =>
      tx.execute(sql`
      SELECT 1 FROM customer_identities WHERE kind = 'zalo_uid'
        AND channel_account_id = ${record.channelAccountId} AND value = ${event.threadId}`),
    );
    if (known.rows.length) return null;
    const reply = await requestZaloProfile(
      redis,
      { tenantId: record.tenantId, channelAccountId: record.channelAccountId, uid: event.threadId },
      waitMs,
    );
    return reply ? { reply } : null;
  };
}
