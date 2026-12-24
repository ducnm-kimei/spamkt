// S26-02d (CLAUDE.md invariants 1, 5, 6): quota-bounded avatar backfill and refresh for non-friend
// Zalo users. Friends and groups get their avatar URL from contact sync (no Zalo call here); a
// non-friend `zalo_uid` identity has no URL source but a profile lookup, so this job asks the
// gateway through `requestZaloProfile` (the same lane as identity lookups) under a budget much
// below the gateway hard cap (profilesPerHour 20): <= 5 lookups per account per hour (a Redis hour
// counter), <= 3 per account per run, <= 6 per run, and an account with a due identity lookup is
// skipped so identity lookups always come first. A failing or unanswered uid only gets a marker
// row (`source_url` NULL, pending), which waits 7 days before it is asked again. Writes run under
// `withTenant`, each in its own transaction and savepoint; logs carry the tenant and a code only,
// never a uid or URL.
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { ZALO_PROFILE_WAIT_MS } from '@spamkt/shared';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { withTenant } from '../../../platform/db/index.js';
import type { JobHandlers } from '../../../platform/queue/index.js';
import { AVATAR_BACKFILL_JOB } from '../avatar-arm.js';
import { saveBackfillAvatar, touchAvatarMarker } from '../channel-avatar.js';
import { requestZaloProfile } from './profile-client.js';
import { applyZaloDisplayName } from '../../customer/zalo-profile-link.js';

export const AVATAR_BACKFILL_PER_HOUR = 5;
export const AVATAR_BACKFILL_PER_ACCOUNT_RUN = 3;
export const AVATAR_BACKFILL_RUN_MAX = 6;
const HOUR_MS = 3_600_000;
const COUNTER_TTL_S = 7200;

export const createAvatarBackfillLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'avatar.backfill', { tenantId: string; code: string }>(level, destination, {
    service: 'avatar',
    messages: ['avatar.backfill'] as const,
    fields: { tenantId: 'tenantId', code: { oneOf: ['backfill_failed'] } },
  } as const);

/** Takes one lookup from the account's hourly budget; any Redis failure refuses (fail closed). */
export async function takeAvatarBackfillSlot(
  redis: Pick<Redis, 'incr' | 'expire'>,
  accountId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  try {
    const key = `avatar:bf:${accountId}:${Math.floor(nowMs / HOUR_MS)}`;
    const used = await redis.incr(key);
    if (used === 1) await redis.expire(key, COUNTER_TTL_S);
    return used <= AVATAR_BACKFILL_PER_HOUR;
  } catch {
    return false;
  }
}

const STOP_CODES = new Set(['rate_limited', 'not_connected', 'unavailable']);

// Non-friend uids of one account whose avatar is missing, was last checked > 7 days ago with no
// avatar, failed > 7 days ago, or whose stored copy is > 30 days old, or whose customer and UID
// identity still have no Zalo name (checked at most every 7 days through the avatar marker's
// updated_at). Never-checked uids first, then the longest-waiting ones. A uid with a pending
// identity lookup is left to that lookup.
const candidatesQuery = (accountId: string) => sql`SELECT i.value AS uid
  FROM customer_identities i
  JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
  LEFT JOIN channel_avatars av ON av.tenant_id = i.tenant_id
    AND av.channel_account_id = i.channel_account_id AND av.kind = 'user' AND av.external_id = i.value
  WHERE i.channel_account_id = ${accountId} AND i.kind = 'zalo_uid'
    AND i.value ~ '^[0-9A-Za-z_-]{1,64}$'
    AND NOT EXISTS (SELECT 1 FROM channel_contacts cc
      WHERE cc.tenant_id = i.tenant_id AND cc.channel_account_id = i.channel_account_id
        AND cc.kind = 'user' AND cc.external_id = i.value AND cc.is_friend AND cc.gone_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM zalo_profile_lookups l
      WHERE l.tenant_id = i.tenant_id AND l.channel_account_id = i.channel_account_id
        AND l.uid = i.value AND l.status = 'pending')
    AND (av.id IS NULL
      OR (av.source_url IS NULL AND av.updated_at < now() - interval '7 days')
      OR (av.status = 'stored' AND av.fetched_at < now() - interval '30 days'
        AND av.updated_at < now() - interval '7 days')
      OR (av.status = 'failed' AND av.updated_at < now() - interval '7 days')
      OR (i.display_name IS NULL AND c.display_name IS NULL
        AND av.updated_at < now() - interval '7 days'))
  ORDER BY (av.id IS NOT NULL), COALESCE(av.updated_at, 'epoch'::timestamptz), i.value
  LIMIT ${AVATAR_BACKFILL_PER_ACCOUNT_RUN}`;

export async function processAvatarBackfill(
  tenantId: string,
  deps: {
    redis: Redis;
    waitMs?: number;
    request?: typeof requestZaloProfile;
    logger?: ReturnType<typeof createAvatarBackfillLogger>;
    saveAvatar?: typeof saveBackfillAvatar;
    touchMarker?: typeof touchAvatarMarker;
  },
): Promise<{ looked: number }> {
  const request = deps.request ?? requestZaloProfile;
  const logger = deps.logger ?? createAvatarBackfillLogger('info');
  const waitMs = deps.waitMs ?? ZALO_PROFILE_WAIT_MS;
  const saveAvatar = deps.saveAvatar ?? saveBackfillAvatar;
  const touchMarker = deps.touchMarker ?? touchAvatarMarker;
  let looked = 0;
  const failed = () => logger.warn('avatar.backfill', { tenantId, code: 'backfill_failed' });
  const accounts = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`SELECT id FROM channel_accounts
          WHERE lifecycle = 'active' AND kind = 'zalo_personal' AND session_state = 'connected'
          ORDER BY id`)
      ).rows,
  );
  for (const { id: accountId } of accounts) {
    if (looked >= AVATAR_BACKFILL_RUN_MAX) break;
    const uids = await withTenant(tenantId, async (tx) => {
      // Identity lookups come first: an account with one due is left alone for this run.
      const due = await tx.execute(sql`SELECT 1 FROM zalo_profile_lookups l
        WHERE l.channel_account_id = ${accountId} AND l.status = 'pending'
          AND (l.next_attempt_at <= now() OR l.last_error LIKE '%rate_limited') LIMIT 1`);
      if (due.rows.length) return [];
      return (await tx.execute<{ uid: string }>(candidatesQuery(accountId))).rows.map((r) => r.uid);
    });
    for (const uid of uids) {
      if (looked >= AVATAR_BACKFILL_RUN_MAX) break;
      if (!(await takeAvatarBackfillSlot(deps.redis, accountId))) break;
      looked++;
      const reply = await request(
        deps.redis,
        { tenantId, channelAccountId: accountId, uid },
        waitMs,
      );
      // The account cannot answer now: stop asking, write nothing, try again next bucket.
      if (reply?.status === 'error' && STOP_CODES.has(reply.code)) break;
      try {
        await withTenant(tenantId, async (tx) => {
          if (reply?.status === 'found') {
            await applyZaloDisplayName(tx, {
              accountId,
              uid,
              displayName: reply.displayName,
            });
            if (reply.avatarUrl)
              await saveAvatar(tx, { accountId, uid, avatarUrl: reply.avatarUrl });
          }
          // Also throttle a missing-name uid whose name the provider did not return (and record
          // a found reply without an avatar); a fresh stored avatar stays untouched.
          await touchMarker(tx, { accountId, uid });
        });
      } catch {
        failed();
      }
    }
  }
  return { looked };
}

export function avatarBackfillHandlers(
  deps: Parameters<typeof processAvatarBackfill>[1],
): JobHandlers {
  return {
    [AVATAR_BACKFILL_JOB]: {
      1: {
        run: async (_data, job) => {
          await processAvatarBackfill(job.tenantId, deps);
        },
      },
    },
  };
}
