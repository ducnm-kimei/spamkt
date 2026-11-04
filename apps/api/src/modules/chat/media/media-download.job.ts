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
import { sqlStateOf, type Tx } from '../../../platform/db/index.js';
import { classify, JobRejectedError, type JobHandlers } from '../../../platform/queue/index.js';
import { MediaStorageError, type MediaStorage } from '../../../platform/storage/media-storage.js';
import { makeThumbnail, THUMBNAIL_TYPES } from './thumbnail.js';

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
    await tx.execute<Pending>(sql`UPDATE attachments SET attempts = LEAST(attempts + 1, 100), updated_at = now()
    WHERE message_id = ${messageId} AND status = 'pending'
    RETURNING id, position, kind, source_url AS "sourceUrl", message_sent_at::text AS "messageSentAt", attempts`)
  ).rows.sort((a, b) => a.position - b.position);
}
async function messageAccount(tx: Tx, messageId: string, sentAt: string) {
  return (
    await tx.execute<{
      channelAccountId: string;
      recalledAt: string | null;
    }>(sql`SELECT channel_account_id AS "channelAccountId", recalled_at::text AS "recalledAt"
    FROM messages WHERE id = ${messageId} AND sent_at = ${sentAt}`)
  ).rows[0];
}
async function markStored(
  tx: Tx,
  id: string,
  value: {
    storageKey: string;
    mimeType: string;
    sizeBytes: number;
    thumbnailKey: string | null;
    width: number | null;
    height: number | null;
  },
) {
  await tx.execute(sql`UPDATE attachments SET status = 'stored', storage_key = ${value.storageKey},
    thumbnail_key = ${value.thumbnailKey}, width = ${value.width}, height = ${value.height},
    mime_type = ${value.mimeType}, size_bytes = ${value.sizeBytes}, stored_at = now(),
    source_url = NULL, error_code = NULL, updated_at = now() WHERE id = ${id} AND status = 'pending'`);
}
async function markFailed(tx: Tx, id: string, code: string) {
  await tx.execute(sql`UPDATE attachments SET status = 'failed', error_code = ${code}, source_url = NULL,
    updated_at = now() WHERE id = ${id} AND status = 'pending'`);
}

async function failPending(tx: Tx, messageId: string) {
  await tx.execute(sql`UPDATE attachments SET status = 'failed', error_code = 'job_exhausted',
    source_url = NULL, updated_at = now() WHERE message_id = ${messageId} AND status = 'pending'`);
}

// Prefer the bounded reader's safe content type; sniff only as a fallback. Its generic
// ftyp fallback is too broad, so unrecognised ISO BMFF brands remain opaque here.
function mediaType(bytes: Uint8Array, contentType: string): string {
  if (contentType !== 'application/octet-stream') return contentType;
  if (new TextDecoder('latin1').decode(bytes.subarray(4, 8)) === 'ftyp') {
    const brand = new TextDecoder('latin1').decode(bytes.subarray(8, 12));
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    const sniffed = sniffMediaType(bytes);
    if (sniffed !== 'video/mp4' || ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V '].includes(brand))
      return sniffed;
    return 'application/octet-stream';
  }
  return sniffMediaType(bytes);
}
export class MediaRetryError extends Error {
  constructor(readonly code: string) {
    super('media download must be retried');
    this.name = 'MediaRetryError';
  }
}
const LOG_SPEC = {
  service: 'media',
  messages: ['media.failed', 'media.retry'] as const,
  fields: {
    tenantId: 'tenantId',
    jobId: 'uuid',
    attachmentId: 'uuid',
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
        'thumbnail_failed',
      ],
    },
  },
} as const;
const scheduler: MediaScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function mediaDownloadHandlers(deps: {
  fetch: MediaFetch;
  storage: Pick<MediaStorage, 'mediaKey' | 'putObject'>;
  thumbnail?: typeof makeThumbnail;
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
          let retryCode: string | undefined;
          try {
            const claimed = await job.inTenant(async (tx) => {
              const rows = await claimPending(tx, messageId);
              if (!rows.length) return undefined;
              const account = await messageAccount(tx, messageId, rows[0]!.messageSentAt);
              if (!account || account.recalledAt !== null) {
                for (const row of rows)
                  await markFailed(tx, row.id, account ? 'recalled' : 'invalid_ref');
                return undefined;
              }
              return { rows, channelAccountId: account.channelAccountId };
            });
            if (!claimed) return;
            for (const row of claimed.rows) {
              try {
                const current = await job.inTenant((tx) =>
                  messageAccount(tx, messageId, row.messageSentAt),
                );
                if (!current || current.recalledAt !== null) {
                  await job.inTenant((tx) =>
                    markFailed(tx, row.id, current ? 'recalled' : 'invalid_ref'),
                  );
                  continue;
                }
                if (row.sourceUrl === null) throw new MediaError('invalid_ref');
                const { bytes, contentType } = await downloadMedia(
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
                const mimeType = mediaType(bytes, contentType);
                const storageKey = deps.storage.mediaKey(
                  job.tenantId,
                  row.messageSentAt,
                  messageId,
                  row.id,
                );
                await deps.storage.putObject(job.tenantId, storageKey, bytes, mimeType);
                let thumb: Awaited<ReturnType<typeof makeThumbnail>> = null;
                let thumbnailKey: string | null = null;
                try {
                  thumb = await (deps.thumbnail ?? makeThumbnail)(bytes, mimeType);
                  if (thumb) {
                    const key = deps.storage.mediaKey(
                      job.tenantId,
                      row.messageSentAt,
                      messageId,
                      row.id,
                      'thumb.webp',
                    );
                    await deps.storage.putObject(job.tenantId, key, thumb.bytes, 'image/webp');
                    thumbnailKey = key;
                  }
                } catch {
                  thumb = null;
                }
                if (thumbnailKey === null && THUMBNAIL_TYPES.some((type) => type === mimeType))
                  logger.warn('media.failed', {
                    tenantId: job.tenantId,
                    jobId: job.jobId,
                    attachmentId: row.id,
                    code: 'thumbnail_failed',
                  });
                await job.inTenant(async (tx) => {
                  const current = await messageAccount(tx, messageId, row.messageSentAt);
                  if (!current || current.recalledAt !== null)
                    await markFailed(tx, row.id, current ? 'recalled' : 'invalid_ref');
                  else
                    await markStored(tx, row.id, {
                      storageKey,
                      mimeType,
                      sizeBytes: bytes.byteLength,
                      thumbnailKey,
                      width: thumb?.width ?? null,
                      height: thumb?.height ?? null,
                    });
                });
              } catch (error) {
                const code =
                  error instanceof MediaError || error instanceof MediaStorageError
                    ? error.code
                    : 'processing_failed';
                const permanent =
                  PERMANENT_MEDIA_ERRORS.some((c) => c === code) ||
                  (error instanceof MediaStorageError && code === 'invalid_key') ||
                  classify(error) instanceof JobRejectedError ||
                  sqlStateOf(error) === '23505';
                let failed = false;
                try {
                  if (permanent) {
                    await job.inTenant((tx) => markFailed(tx, row.id, code));
                    failed = true;
                  } else {
                    retryCode = code;
                    if (code === 'storage_failed')
                      await job.inTenant(async (tx) => {
                        await tx.execute(sql`UPDATE attachments SET attempts = GREATEST(attempts - 1, 0), updated_at = now()
                      WHERE id = ${row.id} AND status = 'pending'`);
                      });
                  }
                } catch {
                  retryCode = 'processing_failed'; // Keep later attachments independent of a DB write failure.
                }
                logger.warn(failed ? 'media.failed' : 'media.retry', {
                  tenantId: job.tenantId,
                  jobId: job.jobId,
                  attachmentId: row.id,
                  code,
                });
              }
            }
          } catch {
            retryCode = 'processing_failed';
          }
          if (job.finalAttempt) await job.inTenant((tx) => failPending(tx, messageId));
          if (retryCode) throw new MediaRetryError(retryCode);
        },
      },
    },
  };
}
