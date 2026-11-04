import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { MediaError, type MediaFetch } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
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
async function fixture(href = 'https://f1.zdn.vn/p.jpg') {
  const f = await h.fixture();
  tenants.push(f.tenantId);
  const m = message(f, {
    msgType: 'chat.photo',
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
          source_url: string | null;
          mime_type: string | null;
          size_bytes: string | null;
          attempts: number;
          error_code: string | null;
          updated_at: string;
        }>(
          sql`SELECT id, status, storage_key, source_url, mime_type, size_bytes, attempts, error_code, updated_at FROM attachments WHERE message_id = ${f.messageId}`,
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
async function run(f: Fixture, handlers: ReturnType<typeof runner>, tenantId = f.tenantId) {
  const handler = handlers['media.download']![1] as JobRunner;
  await handler.run(
    { messageId: f.messageId },
    { tenantId, jobId: uuidv7(), inTenant: (fn) => withTenant(tenantId, fn) },
  );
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
describe('media download job', () => {
  it('stores bytes with sniffed MIME, then reruns without fetching or modifying the row', async () => {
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
      mime_type: 'image/jpeg',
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
    expect(head.ContentType).toBe('image/jpeg');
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
  it('retries four times and records the fifth failure', async () => {
    const f = await fixture();
    const handlers = runner(async () => {
      throw new MediaError('fetch_failed');
    });
    for (let attempt = 1; attempt < 5; attempt++) {
      await expect(run(f, handlers)).rejects.toMatchObject({ code: 'fetch_failed' });
      expect((await snapshot(f))[0]).toMatchObject({ status: 'pending', attempts: attempt });
    }
    await run(f, handlers);
    expect((await snapshot(f))[0]).toMatchObject({
      status: 'failed',
      error_code: 'fetch_failed',
      source_url: null,
      attempts: 5,
    });
  });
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
