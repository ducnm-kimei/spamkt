import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { MediaError, type MediaFetch } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mediaDownloadHandlers } from '../../../src/modules/chat/media/media-download.job.js';
import { MediaStorageError } from '../../../src/platform/storage/media-storage.js';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import {
  createJobLogger,
  jobProcessor,
  type JobRunner,
} from '../../../src/platform/queue/index.js';
import { harness, message } from '../../support/core-ingest.js';
import { mediaStorageFixture } from '../../support/media-storage.js';

const h = harness();
const { storage, client, bucket } = mediaStorageFixture();
const tenants: string[] = [];
beforeAll(async () => {
  const tenant = uuidv7();
  const key = storage.mediaKey(tenant, '2026-12-31', uuidv7(), uuidv7());
  await storage.putObject(tenant, key, Uint8Array.of(1), 'application/octet-stream');
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
});
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3);
const response = (length = jpeg.length) => ({
  status: 200,
  headers: { get: (name: string) => (name === 'content-length' ? String(length) : 'image/png') },
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(jpeg);
      controller.close();
    },
  }),
});
async function fixture(href = 'https://f1.zdn.vn/p.jpg', msgType = 'chat.photo') {
  const f = await h.fixture();
  tenants.push(f.tenantId);
  const m = message(f, {
    msgType,
    attachment: { href, thumb: null, description: null, params: null },
  });
  await f.fake.inject(m);
  const outcomes = h.consume(f);
  await h.drained(f, outcomes, 1);
  await h.stop();
  const row = await withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{ id: string }>(
          sql`SELECT id FROM messages WHERE channel_account_id = ${f.channelAccountId}`,
        )
      ).rows[0]!,
  );
  return { ...f, messageId: row.id };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const snapshot = (f: Fixture) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          status: string;
          storage_key: string | null;
          thumbnail_key: string | null;
          width: number | null;
          height: number | null;
          source_url: string | null;
          mime_type: string | null;
          size_bytes: string | null;
          attempts: number;
          error_code: string | null;
          updated_at: string;
        }>(
          sql`SELECT id, status, storage_key, thumbnail_key, width, height, source_url, mime_type, size_bytes, attempts, error_code, updated_at FROM attachments WHERE message_id = ${f.messageId} ORDER BY position`,
        )
      ).rows,
  );
const objects = async (tenant: string, prefix = `tenants/${tenant}/`) =>
  (await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }))).Contents ?? [];
function runner(fetch: MediaFetch, store = storage) {
  return mediaDownloadHandlers({
    fetch,
    storage: store,
    destination: h.destination,
    logLevel: 'debug',
  });
}
async function run(
  f: Fixture,
  handlers: ReturnType<typeof runner>,
  tenantId = f.tenantId,
  overrides: Partial<Parameters<JobRunner['run']>[1]> = {},
) {
  const handler = handlers['media.download']![1] as JobRunner;
  await handler.run({ messageId: f.messageId }, {
    tenantId,
    jobId: uuidv7(),
    inTenant: (fn) => withTenant(tenantId, fn),
    delay: () => Promise.reject(new Error('delay not expected')),
    rateLimit: () => Promise.reject(new Error('rateLimit not expected')),
    ...overrides,
  } as Parameters<JobRunner['run']>[1]);
}
afterEach(() => h.stop());
afterAll(async () => {
  try {
    for (const tenant of tenants) {
      const found = await objects(tenant);
      if (found.length)
        await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: found.map((o) => ({ Key: o.Key! })) },
          }),
        );
    }
  } finally {
    client.destroy();
    await h.cleanup();
    await closeDatabase();
  }
});
async function addAttachment(f: Fixture) {
  const id = uuidv7();
  await withTenant(f.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO attachments
    (id, tenant_id, message_id, message_sent_at, position, kind, status, source_url)
    SELECT ${id}, tenant_id, message_id, message_sent_at, 1, kind, 'pending', source_url
    FROM attachments WHERE message_id = ${f.messageId} AND position = 0`),
  );
  return id;
}
describe('media download job', () => {
  const fetchBytes =
    (bytes: Uint8Array, mimeType: string): MediaFetch =>
    async () => ({
      status: 200,
      headers: {
        get: (name) => (name === 'content-length' ? String(bytes.byteLength) : mimeType),
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    });
  const photo = () =>
    sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#226688' } })
      .png()
      .toBuffer();
  it('stores both photo objects and original dimensions', async () => {
    const f = await fixture();
    await run(f, runner(fetchBytes(await photo(), 'image/png')));
    const row = (await snapshot(f))[0]!;
    expect(row).toMatchObject({
      status: 'stored',
      thumbnail_key: `${row.storage_key}.thumb.webp`,
      width: 2000,
      height: 1000,
    });
    expect((await objects(f.tenantId)).map((object) => object.Key).sort()).toEqual(
      [row.storage_key, row.thumbnail_key].sort(),
    );
    for (const [key, type] of [
      [row.storage_key, 'image/png'],
      [row.thumbnail_key, 'image/webp'],
    ])
      expect(
        (await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key! }))).ContentType,
      ).toBe(type);
  });
  it('stores a resolved sticker image under its sticker attachment kind (WSM S14-14)', async () => {
    const f = await fixture(
      'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=501&size=130',
      'chat.sticker',
    );
    await run(f, runner(fetchBytes(await photo(), 'image/png')));
    const row = (await snapshot(f))[0]!;
    expect(row).toMatchObject({
      status: 'stored',
      mime_type: 'image/png',
      thumbnail_key: `${row.storage_key}.thumb.webp`,
    });
    const kind = await withTenant(
      f.tenantId,
      async (tx) =>
        (
          await tx.execute<{ kind: string }>(
            sql`SELECT kind FROM attachments WHERE message_id = ${f.messageId}`,
          )
        ).rows[0]?.kind,
    );
    expect(kind).toBe('sticker');
  });

  it('stores a PDF without a thumbnail or failure log', async () => {
    const f = await fixture();
    const start = h.logs.length;
    await run(f, runner(fetchBytes(Buffer.from('%PDF-1.7'), 'application/pdf')));
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'stored',
      thumbnail_key: null,
      width: null,
      height: null,
    });
    expect(await objects(f.tenantId)).toHaveLength(1);
    const logs = h.logs.slice(start).join('');
    expect(logs).not.toContain('media.failed');
    expect(logs).not.toContain('thumbnail_failed');
  });
  it('keeps the original stored when thumbnail upload fails and logs only a code', async () => {
    const f = await fixture();
    const start = h.logs.length;
    await run(
      f,
      mediaDownloadHandlers({
        fetch: fetchBytes(await photo(), 'image/png'),
        storage: {
          mediaKey: storage.mediaKey.bind(storage),
          putObject: async (...args) => {
            if (args[1].endsWith('.thumb.webp')) throw new MediaStorageError('storage_failed');
            await storage.putObject(...args);
          },
        },
        destination: h.destination,
      }),
    );
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'stored',
      thumbnail_key: null,
      width: null,
      height: null,
    });
    expect(await objects(f.tenantId)).toHaveLength(1);
    const logs = h.logs.slice(start).join('');
    expect(logs).toContain('media.failed');
    expect(logs).toContain('thumbnail_failed');
    const thumbnailLog = h.logs
      .slice(start)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.code === 'thumbnail_failed');
    expect(thumbnailLog).toMatchObject({ msg: 'media.failed', code: 'thumbnail_failed' });
    expect(thumbnailLog).not.toHaveProperty('droppedFields');
    for (const secret of ['https://', 'zdn.vn', 'tenants/']) expect(logs).not.toContain(secret);
  });
  it('overwrites both photo objects after a crash before markStored', async () => {
    const f = await fixture();
    let crash = false;
    const handlers = mediaDownloadHandlers({
      fetch: fetchBytes(await photo(), 'image/png'),
      storage: {
        mediaKey: storage.mediaKey.bind(storage),
        putObject: async (...args) => {
          await storage.putObject(...args);
          if (args[1].endsWith('.thumb.webp')) crash = true;
        },
      },
      destination: h.destination,
    });
    await expect(
      run(f, handlers, f.tenantId, {
        inTenant: (fn) => {
          if (crash) {
            crash = false;
            return Promise.reject(new Error('crash before markStored'));
          }
          return withTenant(f.tenantId, fn);
        },
      }),
    ).rejects.toMatchObject({ code: 'processing_failed' });
    expect((await snapshot(f))[0]!.status).toBe('pending');
    expect(await objects(f.tenantId)).toHaveLength(2);
    await run(f, handlers);
    const row = (await snapshot(f))[0]!;
    expect(row).toMatchObject({
      status: 'stored',
      thumbnail_key: `${row.storage_key}.thumb.webp`,
      width: 2000,
      height: 1000,
    });
    expect(await objects(f.tenantId)).toHaveLength(2);
  });
  it('does not consume attachment attempts during a storage outage and recovers on attempt eight', async () => {
    const f = await fixture();
    let calls = 0;
    const handlers = mediaDownloadHandlers({
      fetch: async () => response(),
      storage: {
        mediaKey: storage.mediaKey.bind(storage),
        putObject: async (...args) => {
          if (++calls < 8) throw new MediaStorageError('storage_failed');
          await storage.putObject(...args);
        },
      },
      destination: h.destination,
    });
    for (let i = 0; i < 7; i++) {
      await expect(run(f, handlers)).rejects.toMatchObject({ code: 'storage_failed' });
      expect((await snapshot(f))[0]).toMatchObject({
        status: 'pending',
        attempts: 0,
        source_url: 'https://f1.zdn.vn/p.jpg',
      });
    }
    await run(f, handlers, f.tenantId, { finalAttempt: true });
    expect((await snapshot(f))[0]).toMatchObject({ status: 'stored', attempts: 1 });
  });
  it('clears a storage outage only when BullMQ exhausts the final attempt', async () => {
    const f = await fixture();
    const handlers = mediaDownloadHandlers({
      fetch: async () => response(),
      storage: {
        mediaKey: storage.mediaKey.bind(storage),
        putObject: async () => {
          throw new MediaStorageError('storage_failed');
        },
      },
      destination: h.destination,
    });
    const processor = jobProcessor('media', handlers, createJobLogger('debug', h.destination));
    await expect(
      processor({
        data: {
          tenantId: f.tenantId,
          jobId: uuidv7(),
          type: 'media.download',
          version: 1,
          data: { messageId: f.messageId },
        },
        attemptsMade: 7,
        opts: { attempts: 8 },
        timestamp: Date.now(),
        moveToDelayed: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'JOB_HANDLER_FAILED' });
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'failed',
      error_code: 'job_exhausted',
      source_url: null,
      attempts: 0,
    });
  });
  it('marks invalid_key permanent and still tries later attachments', async () => {
    const f = await fixture();
    await addAttachment(f);
    const first = (await snapshot(f))[0]!.id;
    const handlers = mediaDownloadHandlers({
      fetch: async () => response(),
      storage: {
        mediaKey: (...args) => {
          if (args[3] === first) throw new MediaStorageError('invalid_key');
          return storage.mediaKey(...args);
        },
        putObject: storage.putObject.bind(storage),
      },
      destination: h.destination,
    });
    await run(f, handlers);
    expect((await snapshot(f)).map((r) => [r.status, r.error_code])).toEqual([
      ['failed', 'invalid_key'],
      ['stored', null],
    ]);
  });
  it.each(['23514', '40001'])(
    'isolates a markStored DB error (%s) from later attachments',
    async (code) => {
      const f = await fixture();
      await addAttachment(f);
      let uploads = 0;
      let failNext = false;
      const handlers = mediaDownloadHandlers({
        fetch: async () => response(),
        storage: {
          mediaKey: storage.mediaKey.bind(storage),
          putObject: async (...args) => {
            await storage.putObject(...args);
            if (++uploads === 1) failNext = true;
          },
        },
        destination: h.destination,
      });
      const inTenant: Parameters<JobRunner['run']>[1]['inTenant'] = (fn) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(Object.assign(new Error('DB failure'), { code }));
        }
        return withTenant(f.tenantId, fn);
      };
      if (code === '23514') await run(f, handlers, f.tenantId, { inTenant });
      else
        await expect(run(f, handlers, f.tenantId, { inTenant })).rejects.toMatchObject({
          code: 'processing_failed',
        });
      expect((await snapshot(f)).map((r) => r.status)).toEqual([
        code === '23514' ? 'failed' : 'pending',
        'stored',
      ]);
      if (code === '23514') expect((await snapshot(f))[0]!.error_code).toBe('processing_failed');
    },
  );
  it('retries an unknown row error, tries later rows, and finalises remaining pending rows on exhaustion', async () => {
    const f = await fixture();
    await addAttachment(f);
    const first = (await snapshot(f))[0]!.id;
    const handlers = mediaDownloadHandlers({
      fetch: async () => response(),
      storage: {
        mediaKey: (...args) => {
          if (args[3] === first) throw new Error('unknown failure');
          return storage.mediaKey(...args);
        },
        putObject: storage.putObject.bind(storage),
      },
      destination: h.destination,
    });
    await expect(run(f, handlers)).rejects.toMatchObject({ code: 'processing_failed' });
    expect((await snapshot(f)).map((r) => r.status)).toEqual(['pending', 'stored']);
    await expect(run(f, handlers, f.tenantId, { finalAttempt: true })).rejects.toMatchObject({
      code: 'processing_failed',
    });
    expect((await snapshot(f)).map((r) => [r.status, r.error_code])).toEqual([
      ['failed', 'job_exhausted'],
      ['stored', null],
    ]);
  });
  it('finalises pending rows even when claiming fails on the last attempt', async () => {
    const f = await fixture();
    let fail = true;
    await expect(
      run(
        f,
        runner(async () => response()),
        f.tenantId,
        {
          finalAttempt: true,
          inTenant: (fn) => {
            if (fail) {
              fail = false;
              return Promise.reject(new Error('claim failed'));
            }
            return withTenant(f.tenantId, fn);
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'processing_failed' });
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'failed',
      error_code: 'job_exhausted',
      source_url: null,
    });
  });
  it('skips recalled messages without fetching or storing media', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`UPDATE messages SET recalled_at = now() WHERE id = ${f.messageId}`),
    );
    const fetch = vi.fn<MediaFetch>(async () => response());
    await run(f, runner(fetch));
    expect(fetch).not.toHaveBeenCalled();
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'failed',
      error_code: 'recalled',
      storage_key: null,
    });
    expect(await objects(f.tenantId)).toHaveLength(0);
  });
  it('does not mark stored if a recall arrives while the download is running', async () => {
    const f = await fixture();
    await run(
      f,
      runner(async () => {
        await withTenant(f.tenantId, (tx) =>
          tx.execute(sql`UPDATE messages SET recalled_at = now() WHERE id = ${f.messageId}`),
        );
        return response();
      }),
    );
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'failed',
      error_code: 'recalled',
      storage_key: null,
    });
  });
  it.each([
    ['avif', 'image/avif'],
    ['avis', 'image/avif'],
    ['zzzz', 'application/octet-stream'],
    ['mp42', 'video/mp4'],
  ])('uses a conservative fallback for ftyp brand %s', async (brand, mime) => {
    const f = await fixture();
    const bytes = Buffer.concat([
      Buffer.from([0, 0, 0, 16]),
      Buffer.from(`ftyp${brand}`),
      Buffer.alloc(4),
    ]);
    await run(
      f,
      runner(async () => ({
        status: 200,
        headers: {
          get: (name) =>
            name === 'content-length' ? String(bytes.length) : 'application/octet-stream',
        },
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
      })),
    );
    expect((await snapshot(f))[0]).toMatchObject({ status: 'stored', mime_type: mime });
  });

  it('prefers the safe download content type, then reruns without fetching or modifying the row', async () => {
    const f = await fixture();
    const fetch = vi.fn<MediaFetch>(async () => response());
    const handlers = runner(fetch);
    const processor = jobProcessor('media', handlers, createJobLogger('debug', h.destination));
    await processor({
      data: {
        tenantId: f.tenantId,
        jobId: uuidv7(),
        type: 'media.download',
        version: 1,
        data: { messageId: f.messageId },
      },
      timestamp: Date.now(),
      moveToDelayed: async () => undefined,
    });
    const rows = await snapshot(f);
    expect(rows[0]).toMatchObject({
      status: 'stored',
      source_url: null,
      mime_type: 'image/png',
      attempts: 1,
    });
    expect(Number(rows[0]!.size_bytes)).toBe(jpeg.length);
    expect(rows[0]!.storage_key).toMatch(
      new RegExp(`^tenants/${f.tenantId}/media/[0-9]{4}/[0-9]{2}/${f.messageId}/`),
    );
    const head = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: rows[0]!.storage_key! }),
    );
    expect(head.ContentLength).toBe(jpeg.length);
    expect(head.ContentType).toBe('image/png');
    fetch.mockClear();
    await run(f, handlers);
    expect(fetch).not.toHaveBeenCalled();
    expect(await snapshot(f)).toEqual(rows);
  });
  it('rejects an oversized response before writing any object', async () => {
    const f = await fixture();
    await run(
      f,
      runner(async () => response(50 * 1024 * 1024 + 1)),
    );
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'failed',
      error_code: 'too_large',
      source_url: null,
    });
    expect(await objects(f.tenantId)).toHaveLength(0);
  });
  it('rejects an untrusted host without invoking fetch', async () => {
    const f = await fixture('https://evil.example/x');
    const fetch = vi.fn<MediaFetch>(async () => response());
    await run(f, runner(fetch));
    expect(fetch).not.toHaveBeenCalled();
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'failed',
      error_code: 'host_not_allowed',
      source_url: null,
    });
    expect(await objects(f.tenantId)).toHaveLength(0);
  });
  it.each(['fetch_failed', 'http_error', 'timeout'] as const)(
    'keeps %s retryable beyond five attempts and clears the URL only on the final job attempt',
    async (code) => {
      const f = await fixture();
      const handlers = runner(async () => {
        throw new MediaError(code);
      });
      for (let attempt = 1; attempt < 8; attempt++) {
        await expect(run(f, handlers)).rejects.toMatchObject({ code });
        expect((await snapshot(f))[0]).toMatchObject({
          status: 'pending',
          source_url: 'https://f1.zdn.vn/p.jpg',
          attempts: attempt,
        });
      }
      await expect(run(f, handlers, f.tenantId, { finalAttempt: true })).rejects.toMatchObject({
        code,
      });
      expect((await snapshot(f))[0]).toMatchObject({
        status: 'failed',
        error_code: 'job_exhausted',
        source_url: null,
        attempts: 8,
      });
    },
  );
  it('overwrites the same object after a crash between upload and markStored', async () => {
    const f = await fixture();
    let crash = true;
    const store = {
      mediaKey: storage.mediaKey.bind(storage),
      putObject: async (...args: Parameters<typeof storage.putObject>) => {
        await storage.putObject(...args);
        if (crash) {
          crash = false;
          throw new MediaStorageError('storage_failed');
        }
      },
    };
    const handlers = mediaDownloadHandlers({
      fetch: async () => response(),
      storage: store,
      destination: h.destination,
    });
    await expect(run(f, handlers)).rejects.toMatchObject({ code: 'storage_failed' });
    await run(f, handlers);
    const row = (await snapshot(f))[0]!;
    expect(row.status).toBe('stored');
    expect(
      await objects(f.tenantId, row.storage_key!.slice(0, row.storage_key!.lastIndexOf('/') + 1)),
    ).toHaveLength(1);
  });
  it('cannot claim another tenant’s message', async () => {
    const a = await fixture();
    const b = await fixture();
    const before = [await snapshot(a), await snapshot(b)];
    const fetch = vi.fn<MediaFetch>(async () => response());
    await run(b, runner(fetch), a.tenantId);
    expect(fetch).not.toHaveBeenCalled();
    expect([await snapshot(a), await snapshot(b)]).toEqual(before);
    expect(await objects(a.tenantId)).toHaveLength(0);
    expect(await objects(b.tenantId)).toHaveLength(0);
  });
  it('logs codes without CDN URLs or object keys', async () => {
    const f = await fixture();
    const start = h.logs.length;
    const handlers = runner(async () => {
      throw new MediaError('fetch_failed');
    });
    await expect(run(f, handlers)).rejects.toMatchObject({ code: 'fetch_failed' });
    const logs = h.logs.slice(start).join('');
    expect(logs).toContain('media.retry');
    for (const secret of ['zdn.vn', 'https://', 'tenants/']) expect(logs).not.toContain(secret);
  });
});
