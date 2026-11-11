// S3-15b (US-PUSH-03, US-PUSH-04; brainstorm §3.2; invariants 1, 2, 7): which conversations a user
// has open, per socket, as the client says through `push.presence`. A Redis HASH per tenant and user
// (field = socket id, value = `<conversationId>|<expires ms>`, the key expires PUSH_PRESENCE_TTL_MS
// after its last write); ids and instants only. No socket.io here: the push worker reads it too.
// It only lowers the user's own pushes, so no permission is checked on the conversation.
import { PUSH_PRESENCE_TTL_MS } from '@spamkt/shared';
import type { Redis } from 'ioredis';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENTRY = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\|(\d+)$/;
const id = (v: string) => {
  if (!UUID.test(v)) throw new RangeError('presence ids are lower-case UUIDs');
  return v;
};

export const presenceKey = (tenantId: string, userId: string) =>
  `spamkt:push:presence:${id(tenantId)}:${id(userId)}`;

export interface PresenceWrite {
  readonly tenantId: string;
  readonly userId: string;
  readonly socketId: string;
  readonly conversationId: string | null;
  readonly nowMs: number;
}

/** Sets (or, for null, removes) this socket's open conversation. Rejects on any Redis error. */
export async function writePresence(redis: Redis, w: PresenceWrite): Promise<void> {
  const key = presenceKey(w.tenantId, w.userId);
  if (w.conversationId === null) {
    await redis.hdel(key, w.socketId);
    return;
  }
  const value = `${w.conversationId.toLowerCase()}|${w.nowMs + PUSH_PRESENCE_TTL_MS}`;
  const replies = await redis
    .multi()
    .hset(key, w.socketId, value)
    .pexpire(key, PUSH_PRESENCE_TTL_MS)
    .exec();
  const failed = replies === null || replies.some(([error]) => error !== null);
  if (failed) throw new Error('REALTIME_PRESENCE_FAILED');
}

/** Removes this socket's entry (disconnect). Rejects on a Redis error. */
export async function clearPresence(
  redis: Redis,
  tenantId: string,
  userId: string,
  socketId: string,
): Promise<void> {
  await redis.hdel(presenceKey(tenantId, userId), socketId);
}

/** userId → the conversations it has open now (users with none are absent). Expired or malformed
 * entries are skipped, nothing is cleaned. A Redis error gives an empty Map: fail open, at worst one
 * extra push, never a lost one (brainstorm §3.2). */
export async function openConversations(
  redis: Redis,
  tenantId: string,
  userIds: readonly string[],
  nowMs: number,
): Promise<Map<string, Set<string>>> {
  const users = [...new Set(userIds)];
  const keys = users.map((u) => presenceKey(tenantId, u)); // a bad id is a bug: it throws
  const open = new Map<string, Set<string>>();
  if (keys.length === 0) return open;
  try {
    const pipeline = redis.pipeline();
    for (const key of keys) pipeline.hgetall(key);
    const replies = await pipeline.exec();
    if (replies === null || replies.some(([error]) => error !== null)) return new Map();
    replies.forEach(([, hash], i) => {
      const found = new Set<string>();
      for (const value of Object.values((hash ?? {}) as Record<string, string>)) {
        const [, conversationId, expires] = ENTRY.exec(value) ?? [];
        if (conversationId !== undefined && Number(expires) > nowMs) found.add(conversationId);
      }
      if (found.size > 0) open.set(users[i]!, found);
    });
    return open;
  } catch {
    return new Map();
  }
}
