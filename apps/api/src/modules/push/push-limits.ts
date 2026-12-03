// S3-15c (US-PUSH-05; brainstorm §3.5; invariants 1, 7): storm protection and daily counters for the
// business push sender. Pure functions over a given Redis client (they open nothing and report
// nothing). Keys carry the tenant: spamkt:push:cd:<tenant>:<user>:<conversation>:<group> (cooldown),
// spamkt:push:cap:<tenant>:<user> (per-user cap), spamkt:push:metric:<tenant>:<YYYY-MM-DD UTC>.
// Values are counts only. A Redis error throws: the caller does not send (fail closed).
import { CAMPAIGN_PUSH_KINDS, INVENTORY_PUSH_KINDS, SHIFT_PUSH_KINDS } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { ApiPushDeliveryConfig } from '../../platform/config/config.module.js';
import type { BusinessPushKind } from './push-payload.js';

/** Cooldown groups: a message and a queue push of one conversation share `chat`. */
export const PUSH_GROUPS = [
  'chat',
  'mention',
  'assigned',
  'sla',
  'appointment',
  // One group per shift kind: shift_changed and appointments_affected share the branch id, so a
  // shared cooldown would drop the later push.
  ...SHIFT_PUSH_KINDS,
  // One group per campaign kind: kinds of one campaign share its id (same reasoning as shifts).
  ...CAMPAIGN_PUSH_KINDS,
  ...INVENTORY_PUSH_KINDS,
] as const;
export type PushGroup = (typeof PUSH_GROUPS)[number];
export const pushGroupOf = (kind: BusinessPushKind): PushGroup =>
  kind === 'appointment_pending' ||
  kind === 'appointment_pending_overdue' ||
  kind === 'appointment_assigned' ||
  kind === 'appointment_proposal_failed'
    ? 'appointment'
    : kind === 'message' || kind === 'queue'
      ? 'chat'
      : kind;

// KEYS: cooldown, cap. ARGV: cooldownMs, cap, windowMs. The window starts at the first claim and is
// never extended; a capped claim sets no cooldown.
const CLAIM_SCRIPT = `if redis.call('EXISTS', KEYS[1]) == 1 then return 'cooldown' end
local n = tonumber(redis.call('GET', KEYS[2]) or '0')
if n >= tonumber(ARGV[2]) then return 'capped' end
redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
local c = redis.call('INCR', KEYS[2])
if c == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[3]) end
return 'ok'`;

export type PushClaim = 'ok' | 'cooldown' | 'capped';
export interface PushClaimTarget {
  readonly tenantId: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly group: PushGroup;
}

const uuid = z.uuid();
function idOf(value: string): string {
  if (!uuid.safeParse(value).success) throw new RangeError('invalid push limit id');
  return value.toLowerCase();
}

/** Claims one push for (user, conversation, group) under the cooldown and the per-user cap. */
export async function claimPush(
  redis: Redis,
  target: PushClaimTarget,
  limits: ApiPushDeliveryConfig,
): Promise<PushClaim> {
  const tenantId = idOf(target.tenantId);
  const userId = idOf(target.userId);
  const conversationId = idOf(target.conversationId);
  if (!(PUSH_GROUPS as readonly string[]).includes(target.group))
    throw new RangeError('invalid push group');
  if (limits.userCap === 0) return 'capped';
  const result = await redis.eval(
    CLAIM_SCRIPT,
    2,
    `spamkt:push:cd:${tenantId}:${userId}:${conversationId}:${target.group}`,
    `spamkt:push:cap:${tenantId}:${userId}`,
    limits.cooldownS * 1000,
    limits.userCap,
    limits.userWindowS * 1000,
  );
  if (result === 'ok' || result === 'cooldown' || result === 'capped') return result;
  throw new Error('unexpected push claim result');
}

export const PUSH_METRICS = [
  'sent',
  'failed',
  'skipped_cooldown',
  'skipped_cap',
  'opened',
] as const;
export type PushMetric = (typeof PUSH_METRICS)[number];
const METRIC_TTL_S = 40 * 86_400;

/** Adds `by` to one daily counter of the tenant (UTC day of `at`), kept 40 days. */
export async function recordPushMetric(
  redis: Redis,
  tenantId: string,
  field: PushMetric,
  at: Date = new Date(),
  by = 1,
): Promise<void> {
  const tenant = idOf(tenantId);
  if (!(PUSH_METRICS as readonly string[]).includes(field) || !Number.isSafeInteger(by) || by < 1)
    throw new RangeError('invalid push metric');
  const key = `spamkt:push:metric:${tenant}:${at.toISOString().slice(0, 10)}`;
  const replies = await redis.multi().hincrby(key, field, by).expire(key, METRIC_TTL_S).exec();
  if (replies === null) throw new Error('push metric not recorded');
  for (const [error] of replies) if (error) throw error;
}
