// S26-02b (CLAUDE.md invariants 1, 7, 10): downloads pending Zalo avatar URLs (CDN hosts only, via
// the bounded `downloadMedia` reader), normalizes them to a 240x240 WebP (makeAvatar), stores them
// under the tenant prefix and marks the row `stored`. Runs as spa_app in withTenant. Each row is
// claimed with a short lease (`next_attempt_at` pushed out) in its own committed transaction, so no
// transaction stays open during network or storage I/O and two workers never fetch the same row.
// The result is written with a guard (same id, same source_url, still pending, same attempts): a
// URL that changed during the fetch, or a lost lease, writes nothing and removes the new object.
// A refresh keeps the old copy visible until the new one is stored (readers use
// `storage_key IS NOT NULL`). Logs carry ids and a code only: never a URL, key or uid.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import {
  downloadMedia,
  MediaError,
  PERMANENT_MEDIA_ERRORS,
  type MediaFetch,
  type MediaScheduler,
} from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import type { JobHandlers } from '../../platform/queue/index.js';
import {
  MediaStorageError,
  type AvatarKind,
  type MediaStorage,
} from '../../platform/storage/media-storage.js';
import { AVATAR_MAX_BYTES, AvatarImageError, makeAvatar } from '../chat/media/avatar-image.js';
import { AVATAR_FETCH_JOB } from './avatar-arm.js';

export const AVATAR_BATCH = 10;
/** A claimed row is not due again for this long (a crashed worker's row comes back after it). */
export const AVATAR_LEASE_S = 90;
/** A run that filled its batch continues after this delay; an idle tenant is re-armed by status. */
export const AVATAR_MORE_MS = 5_000;
export const AVATAR_MAX_ATTEMPTS = 8;
export const AVATAR_FETCH_TIMEOUT_MS = 15_000;
/** Delay after the n-th transient failure (index n - 1); the 8th failure is terminal. */
export const AVATAR_BACKOFF_MS = [
  60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 86_400_000, 86_400_000,
] as const;

export function classifyAvatarError(error: unknown): { code: string; permanent: boolean } {
  if (error instanceof MediaError)
    return { code: error.code, permanent: PERMANENT_MEDIA_ERRORS.some((c) => c === error.code) };
  if (error instanceof AvatarImageError) return { code: 'bad_image', permanent: true };
  if (error instanceof MediaStorageError)
    return { code: error.code, permanent: error.code === 'invalid_key' };
  return { code: 'processing_failed', permanent: false };
}

const LOG_SPEC = {
  service: 'avatar',
  messages: ['avatar.failed', 'avatar.retry'] as const,
  fields: {
    tenantId: 'tenantId',
    jobId: 'uuid',
    avatarId: 'uuid',
    // The generic logger code validator accepts uppercase codes only.
    code: {
      oneOf: [
        ...PERMANENT_MEDIA_ERRORS,
        'not_started',
        'http_error',
        'bad_response',
        'bad_content',
        'timeout',
        'fetch_failed',
        'invalid_key',
        'storage_failed',
        'processing_failed',
        'bad_image',
      ],
    },
  },
} as const;
export const createAvatarLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<
    'avatar.failed' | 'avatar.retry',
    { tenantId: string; jobId: string; avatarId: string; code: string }
  >(level, destination, LOG_SPEC);

const scheduler: MediaScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type Claimed = {
  id: string;
  accountId: string;
  kind: AvatarKind;
  externalId: string;
  sourceUrl: string;
  attempts: number;
  previousKey: string | null;
};

export interface AvatarFetchDeps {
  fetch: MediaFetch;
  storage: Pick<MediaStorage, 'avatarKey' | 'putObject' | 'deleteObject'>;
  scheduler?: MediaScheduler;
  timeoutMs?: number;
  limit?: number;
  jobId?: string;
  logger?: ReturnType<typeof createAvatarLogger>;
}

// One due row, claimed by pushing its next_attempt_at out by the lease (committed at once).
async function claimOne(tenantId: string): Promise<Claimed | undefined> {
  return withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<Claimed>(sql`WITH due AS (
          SELECT v.id FROM channel_avatars v
          JOIN channel_accounts a ON a.tenant_id = v.tenant_id AND a.id = v.channel_account_id
          WHERE v.source_url IS NOT NULL AND v.status = 'pending'
            AND (v.next_attempt_at IS NULL OR v.next_attempt_at <= now())
            AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'
          ORDER BY v.next_attempt_at NULLS FIRST, v.id
          LIMIT 1 FOR UPDATE OF v SKIP LOCKED)
        UPDATE channel_avatars v SET next_attempt_at = clock_timestamp() + make_interval(secs => ${AVATAR_LEASE_S}::double precision),
          updated_at = now()
        FROM due WHERE v.id = due.id
        RETURNING v.id, v.channel_account_id AS "accountId", v.kind, v.external_id AS "externalId",
          v.source_url AS "sourceUrl", v.attempts, v.storage_key AS "previousKey"`)
      ).rows[0],
  );
}

async function bestEffortDelete(
  storage: AvatarFetchDeps['storage'],
  tenantId: string,
  key: string | null | undefined,
): Promise<void> {
  if (!key) return;
  try {
    await storage.deleteObject(tenantId, key);
  } catch {
    /* an orphaned object is harmless; the row is already consistent */
  }
}

async function storeResult(
  tenantId: string,
  row: Claimed,
  key: string,
  storage: AvatarFetchDeps['storage'],
): Promise<boolean> {
  const stored = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`UPDATE channel_avatars SET status = 'stored',
          storage_key = ${key}, mime_type = 'image/webp', fetched_at = now(), attempts = 0,
          last_error = NULL, next_attempt_at = NULL, updated_at = now()
        WHERE id = ${row.id} AND source_url = ${row.sourceUrl} AND status = 'pending'
          AND attempts = ${row.attempts} RETURNING id`)
      ).rows.length === 1,
  );
  if (stored) {
    if (row.previousKey && row.previousKey !== key)
      await bestEffortDelete(storage, tenantId, row.previousKey);
    return true;
  }
  // The URL changed or the lease was lost: the row keeps whatever it has; drop our object unless
  // it is the very object the row now points at (same content, same key).
  try {
    const current = await withTenant(
      tenantId,
      async (tx) =>
        (
          await tx.execute<{ key: string | null }>(sql`SELECT storage_key AS key
            FROM channel_avatars WHERE id = ${row.id}`)
        ).rows[0]?.key,
    );
    if (current !== key) await bestEffortDelete(storage, tenantId, key);
  } catch {
    /* keep the object: deleting without knowing could remove the live copy */
  }
  return false;
}

async function recordFailure(
  tenantId: string,
  row: Claimed,
  code: string,
  terminal: boolean,
): Promise<void> {
  const next = terminal
    ? sql`status = 'failed', next_attempt_at = NULL`
    : sql`status = 'pending', next_attempt_at = now() + make_interval(secs => ${(AVATAR_BACKOFF_MS[row.attempts] ?? AVATAR_BACKOFF_MS[AVATAR_BACKOFF_MS.length - 1]!) / 1000}::double precision)`;
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_avatars SET ${next}, attempts = ${row.attempts + 1},
      last_error = ${code}, updated_at = now()
      WHERE id = ${row.id} AND source_url = ${row.sourceUrl} AND status = 'pending'
        AND attempts = ${row.attempts}`),
  );
}

export async function processDueAvatars(
  tenantId: string,
  deps: AvatarFetchDeps,
): Promise<{ claimed: number; stored: number; failed: number; retried: number; more: boolean }> {
  const limit = Math.max(1, Math.floor(deps.limit ?? AVATAR_BATCH));
  const logger = deps.logger ?? createAvatarLogger('info');
  const jobId = deps.jobId ?? uuidv7();
  const result = { claimed: 0, stored: 0, failed: 0, retried: 0, more: false };
  while (result.claimed < limit) {
    const row = await claimOne(tenantId);
    if (!row) break;
    result.claimed += 1;
    try {
      const { bytes } = await downloadMedia(
        {
          tenantId,
          channelAccountId: row.accountId,
          externalEventId: row.id,
          href: row.sourceUrl,
        },
        { maxBytes: AVATAR_MAX_BYTES },
        {
          account: { tenantId, channelAccountId: row.accountId, kind: 'zalo_personal' },
          fetch: deps.fetch,
          scheduler: deps.scheduler ?? scheduler,
          timeoutMs: deps.timeoutMs ?? AVATAR_FETCH_TIMEOUT_MS,
        },
      );
      const avatar = await makeAvatar(bytes);
      const key = deps.storage.avatarKey(
        tenantId,
        row.accountId,
        row.kind,
        row.externalId,
        avatar.hash,
      );
      await deps.storage.putObject(tenantId, key, avatar.bytes, 'image/webp');
      if (await storeResult(tenantId, row, key, deps.storage)) result.stored += 1;
    } catch (error) {
      const { code, permanent } = classifyAvatarError(error);
      const terminal = permanent || row.attempts + 1 >= AVATAR_MAX_ATTEMPTS;
      try {
        await recordFailure(tenantId, row, code, terminal);
      } catch {
        /* the lease expires and the row is due again */
      }
      if (terminal) result.failed += 1;
      else result.retried += 1;
      logger.warn(terminal ? 'avatar.failed' : 'avatar.retry', {
        tenantId,
        jobId,
        avatarId: row.id,
        code,
      });
    }
  }
  result.more = result.claimed === limit;
  return result;
}

export function avatarFetchHandlers(
  deps: Omit<AvatarFetchDeps, 'jobId' | 'logger' | 'limit'> & {
    destination?: DestinationStream;
    logLevel?: LogLevel;
  },
): JobHandlers {
  const logger = createAvatarLogger(deps.logLevel ?? 'info', deps.destination);
  return {
    [AVATAR_FETCH_JOB]: {
      1: {
        run: async (_data, job) => {
          const result = await processDueAvatars(job.tenantId, {
            ...deps,
            jobId: job.jobId,
            logger,
          });
          if (result.more) await job.delay(AVATAR_MORE_MS);
        },
      },
    },
  };
}
