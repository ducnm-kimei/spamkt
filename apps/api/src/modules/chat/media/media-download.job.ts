import { sql } from 'drizzle-orm';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import {
  DEFAULT_MEDIA_MAX_BYTES,
  downloadMedia,
  MediaError,
  PERMANENT_MEDIA_ERRORS,
  sniffMediaType,
  type MediaFetch,
  type MediaScheduler,
} from '@spamkt/shared';
import type { Tx } from '../../../platform/db/index.js';
import type { JobHandlers } from '../../../platform/queue/index.js';
import { MediaStorageError, type MediaStorage } from '../../../platform/storage/media-storage.js';

type Pending = {
  id: string;
  position: number;
  kind: string;
  sourceUrl: string | null;
  messageSentAt: string;
  attempts: number;
};
async function claimPending(tx: Tx, messageId: string) {
  return (
    await tx.execute<Pending>(sql`UPDATE attachments SET attempts = attempts + 1, updated_at = now()
    WHERE message_id = ${messageId} AND status = 'pending'
    RETURNING id, position, kind, source_url AS "sourceUrl", message_sent_at::text AS "messageSentAt", attempts`)
  ).rows.sort((a, b) => a.position - b.position);
}
async function messageAccount(tx: Tx, messageId: string, sentAt: string) {
  return (
    await tx.execute<{
      channelAccountId: string;
    }>(sql`SELECT channel_account_id AS "channelAccountId"
    FROM messages WHERE id = ${messageId} AND sent_at = ${sentAt}`)
  ).rows[0];
}
async function markStored(
  tx: Tx,
  id: string,
  value: { storageKey: string; mimeType: string; sizeBytes: number },
) {
  await tx.execute(sql`UPDATE attachments SET status = 'stored', storage_key = ${value.storageKey},
    mime_type = ${value.mimeType}, size_bytes = ${value.sizeBytes}, stored_at = now(),
    source_url = NULL, error_code = NULL, updated_at = now() WHERE id = ${id} AND status = 'pending'`);
}
async function markFailed(tx: Tx, id: string, code: string) {
  await tx.execute(sql`UPDATE attachments SET status = 'failed', error_code = ${code}, source_url = NULL,
    updated_at = now() WHERE id = ${id} AND status = 'pending'`);
}

export const MEDIA_MAX_ATTEMPTS = 5;
export class MediaRetryError extends Error {
  constructor(readonly code: string) {
    super('media download must be retried');
    this.name = 'MediaRetryError';
  }
}
const LOG_SPEC = {
  service: 'media',
  messages: ['media.failed', 'media.retry'] as const,
  fields: { tenantId: 'tenantId', jobId: 'uuid', attachmentId: 'uuid', code: 'code' },
} as const;
const scheduler: MediaScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function mediaDownloadHandlers(deps: {
  fetch: MediaFetch;
  storage: Pick<MediaStorage, 'mediaKey' | 'putObject'>;
  maxAttempts?: number;
  timeoutMs?: number;
  scheduler?: MediaScheduler;
  destination?: DestinationStream;
  logLevel?: LogLevel;
}): JobHandlers {
  const logger = createLogger<
    'media.failed' | 'media.retry',
    { tenantId: string; jobId: string; attachmentId: string; code: string }
  >(deps.logLevel ?? 'info', deps.destination, LOG_SPEC);
  return {
    'media.download': {
      1: {
        async run(data, job) {
          const messageId = data.messageId as string;
          const claimed = await job.inTenant(async (tx) => {
            const rows = await claimPending(tx, messageId);
            if (!rows.length) return undefined;
            const account = await messageAccount(tx, messageId, rows[0]!.messageSentAt);
            if (!account) {
              for (const row of rows) await markFailed(tx, row.id, 'invalid_ref');
              return undefined;
            }
            return { rows, channelAccountId: account.channelAccountId };
          });
          if (!claimed) return;
          let retryCode: string | undefined;
          for (const row of claimed.rows) {
            try {
              if (row.sourceUrl === null) throw new MediaError('invalid_ref');
              const { bytes } = await downloadMedia(
                {
                  tenantId: job.tenantId,
                  channelAccountId: claimed.channelAccountId,
                  externalEventId: row.id,
                  href: row.sourceUrl,
                },
                { maxBytes: DEFAULT_MEDIA_MAX_BYTES },
                {
                  account: {
                    tenantId: job.tenantId,
                    channelAccountId: claimed.channelAccountId,
                    kind: 'zalo_personal',
                  },
                  fetch: deps.fetch,
                  scheduler: deps.scheduler ?? scheduler,
                  timeoutMs: deps.timeoutMs,
                },
              );
              const mimeType = sniffMediaType(bytes);
              const storageKey = deps.storage.mediaKey(
                job.tenantId,
                row.messageSentAt,
                messageId,
                row.id,
              );
              await deps.storage.putObject(job.tenantId, storageKey, bytes, mimeType);
              await job.inTenant((tx) =>
                markStored(tx, row.id, { storageKey, mimeType, sizeBytes: bytes.byteLength }),
              );
            } catch (error) {
              if (
                !(error instanceof MediaError) &&
                !(error instanceof MediaStorageError && error.code === 'storage_failed')
              )
                throw error;
              const code = error.code;
              const permanent = PERMANENT_MEDIA_ERRORS.some((c) => c === code);
              const failed = permanent || row.attempts >= (deps.maxAttempts ?? MEDIA_MAX_ATTEMPTS);
              if (failed) await job.inTenant((tx) => markFailed(tx, row.id, code));
              else retryCode = code;
              logger.warn(failed ? 'media.failed' : 'media.retry', {
                tenantId: job.tenantId,
                jobId: job.jobId,
                attachmentId: row.id,
                code,
              });
            }
          }
          if (retryCode) throw new MediaRetryError(retryCode);
        },
      },
    },
  };
}
