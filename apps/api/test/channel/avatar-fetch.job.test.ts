// S26-02b (CLAUDE.md invariants 1, 7, 10): the avatar fetch worker against real Postgres (RLS,
// spa_app) and MinIO; the CDN is a fake MediaFetch (no network). Synthetic uids and URLs; none of
// them, nor an object key, may reach the logs.
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import type { MediaFetch, MediaResponse } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { Writable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import {
  createChannelAccount,
  markChannelAccountRemoved,
} from '../../src/modules/channel/channel-account.repository.js';
import {
  AVATAR_BACKOFF_MS,
  avatarFetchHandlers,
  createAvatarLogger,
  processDueAvatars,
} from '../../src/modules/channel/avatar-fetch.job.js';
import { makeAvatar } from '../../src/modules/chat/media/avatar-image.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { MediaStorageError } from '../../src/platform/storage/media-storage.js';
import { mediaStorageFixture } from '../support/media-storage.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const { storage, client, bucket } = mediaStorageFixture();
afterAll(closeDatabase);

const logs: string[] = [];
const logger = createAvatarLogger(
  'debug',
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  }),
);

async function fixture() {
  const tenantId = await createTestTenant(`Avatar fetch ${uuidv7()}`);
  const branchId = uuidv7();
  const createdBy = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: createdBy,
      tenantId,
      fullName: `Owner ${createdBy}`,
      email: `${createdBy}@example.vn`,
    });
  });
  const account = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy, kind: 'zalo_personal' }, 1),
  );
  if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return { tenantId, accountId: account.id };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const urlOf = (name: string) => `https://s120-ava-talk.zadn.vn/a/${name}.jpg`;
async function seed(f: Fixture, name = uuidv7().replaceAll('-', ''), url = urlOf(name)) {
  const id = uuidv7();
  await withTenant(f.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO channel_avatars
      (tenant_id, id, channel_account_id, kind, external_id, source_url)
      VALUES (current_setting('app.tenant_id')::uuid, ${id}, ${f.accountId}, 'user', ${name}, ${url})`),
  );
  return { id, name, url };
}
type Row = {
  status: string;
  attempts: number;
  last_error: string | null;
  storage_key: string | null;
  mime_type: string | null;
  fetched_at: string | null;
  source_url: string | null;
  next_attempt_at: string | null;
  in_secs: number | null;
};
const row = (f: Fixture, id: string) =>
  withTenant(
    f.tenantId,
    async (tx) =>
      (
        await tx.execute<Row>(sql`SELECT status, attempts, last_error, storage_key, mime_type,
          fetched_at, source_url, next_attempt_at,
          extract(epoch FROM (next_attempt_at - now()))::float AS in_secs
        FROM channel_avatars WHERE id = ${id}`)
      ).rows[0]!,
  );
const patch = (f: Fixture, id: string, set: ReturnType<typeof sql>) =>
  withTenant(f.tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_avatars SET ${set} WHERE id = ${id}`),
  );

const png = (r: number, g: number, b: number, size = 300) =>
  sharp({ create: { width: size, height: size, channels: 3, background: { r, g, b } } })
    .png()
    .toBuffer();
const ok = (bytes: Uint8Array, type = 'image/png', length = bytes.length): MediaResponse => ({
  status: 200,
  headers: {
    get: (name: string) =>
      name === 'content-type' ? type : name === 'content-length' ? String(length) : null,
  },
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }),
});
function cdn(handler: (url: string) => Promise<MediaResponse> | MediaResponse) {
  const calls: string[] = [];
  const fetch: MediaFetch = async (url) => {
    calls.push(url);
    return handler(url);
  };
  return { fetch, calls };
}
const exists = async (key: string) => {
  try {
    return await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  } catch {
    return null;
  }
};
const keyOf = async (f: Fixture, name: string, bytes: Uint8Array) =>
  storage.avatarKey(f.tenantId, f.accountId, 'user', name, (await makeAvatar(bytes)).hash);
const run = (f: Fixture, fetch: MediaFetch, limit?: number) =>
  processDueAvatars(f.tenantId, {
    fetch,
    storage,
    logger,
    ...(limit === undefined ? {} : { limit }),
  });

describe('avatar fetch worker (S26-02b)', () => {
  it('stores a pending avatar as a WebP under the tenant prefix, then does no I/O on rerun', async () => {
    const f = await fixture();
    const a = await seed(f);
    const bytes = await png(200, 10, 10);
    const net = cdn(() => ok(bytes));
    const first = await run(f, net.fetch);
    expect(first).toMatchObject({ claimed: 1, stored: 1, failed: 0, retried: 0, more: false });
    const stored = await row(f, a.id);
    const key = await keyOf(f, a.name, bytes);
    expect(stored).toMatchObject({
      status: 'stored',
      storage_key: key,
      mime_type: 'image/webp',
      attempts: 0,
      last_error: null,
      next_attempt_at: null,
    });
    expect(stored.fetched_at).not.toBeNull();
    expect(key.startsWith(`tenants/${f.tenantId}/avatars/`)).toBe(true);
    expect((await exists(key))?.ContentType).toBe('image/webp');
    const again = cdn(() => ok(bytes));
    expect(await run(f, again.fetch)).toMatchObject({ claimed: 0, stored: 0 });
    expect(again.calls).toHaveLength(0);
  });

  it('writes nothing and removes its new object when the URL changed during the fetch', async () => {
    const f = await fixture();
    const a = await seed(f);
    const red = await png(200, 10, 10);
    await run(f, cdn(() => ok(red)).fetch);
    const redKey = await keyOf(f, a.name, red);
    await patch(f, a.id, sql`source_url = ${urlOf('b-' + a.name)}`);
    const green = await png(10, 200, 10);
    const greenKey = await keyOf(f, a.name, green);
    const net = cdn(async () => {
      await patch(f, a.id, sql`source_url = ${urlOf('c-' + a.name)}`);
      return ok(green);
    });
    // limit 1: the trigger resets the row to pending (no backoff) on the URL change, so a larger
    // limit would claim it again at once for the new URL and store it.
    expect(await run(f, net.fetch, 1)).toMatchObject({ claimed: 1, stored: 0 });
    const current = await row(f, a.id);
    expect(current).toMatchObject({ status: 'pending', source_url: urlOf('c-' + a.name) });
    expect(current.storage_key).toBe(redKey);
    expect(await exists(greenKey)).toBeNull();
    expect(await exists(redKey)).not.toBeNull();
  });

  it('refresh stores a new key and deletes the old object; same content deletes nothing', async () => {
    const f = await fixture();
    const a = await seed(f);
    const red = await png(200, 10, 10);
    await run(f, cdn(() => ok(red)).fetch);
    const redKey = await keyOf(f, a.name, red);
    const green = await png(10, 200, 10);
    await patch(f, a.id, sql`source_url = ${urlOf('g-' + a.name)}`);
    expect(await run(f, cdn(() => ok(green)).fetch)).toMatchObject({ stored: 1 });
    const greenKey = await keyOf(f, a.name, green);
    expect((await row(f, a.id)).storage_key).toBe(greenKey);
    expect(await exists(redKey)).toBeNull();
    expect(await exists(greenKey)).not.toBeNull();
    await patch(f, a.id, sql`source_url = ${urlOf('h-' + a.name)}`);
    expect(await run(f, cdn(() => ok(green)).fetch)).toMatchObject({ stored: 1 });
    expect((await row(f, a.id)).storage_key).toBe(greenKey);
    expect(await exists(greenKey)).not.toBeNull();
  });

  describe('permanent failures end as failed with a code', () => {
    const big = 3 * 1024 * 1024;
    const cases: [string, string | undefined, () => MediaResponse, string][] = [
      [
        'non-allowlisted host',
        'https://evil.example.com/a.jpg',
        () => ok(Uint8Array.of(1)),
        'host_not_allowed',
      ],
      [
        'redirect',
        undefined,
        () => ({ status: 302, headers: { get: () => null }, body: null }),
        'redirect_refused',
      ],
      ['over 2 MiB', undefined, () => ok(Uint8Array.of(1), 'image/png', big), 'too_large'],
      [
        'SVG',
        undefined,
        () =>
          ok(
            new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
            'image/svg+xml',
          ),
        'bad_image',
      ],
      [
        'undecodable PNG',
        undefined,
        () => ok(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3)),
        'bad_image',
      ],
    ];
    it.each(cases)('%s', async (_name, url, respond, code) => {
      const f = await fixture();
      const a = await seed(f, undefined, url);
      const net = cdn(() => respond());
      expect(await run(f, net.fetch)).toMatchObject({
        claimed: 1,
        stored: 0,
        failed: 1,
        retried: 0,
      });
      expect(await row(f, a.id)).toMatchObject({
        status: 'failed',
        last_error: code,
        next_attempt_at: null,
        attempts: 1,
        storage_key: null,
      });
      expect(net.calls.length).toBeLessThanOrEqual(1);
    });
  });

  describe('transient failures back off and keep the old copy', () => {
    const cases: [
      string,
      (() => Promise<MediaResponse> | MediaResponse) | 'timeout' | 'put',
      string,
    ][] = [
      ['HTTP 500', () => ({ status: 500, headers: { get: () => null }, body: null }), 'http_error'],
      ['timeout', 'timeout', 'timeout'],
      ['text/html', () => ok(new TextEncoder().encode('oops'), 'text/html'), 'bad_content'],
      ['storage put failure', 'put', 'storage_failed'],
    ];
    it.each(cases)('%s', async (_name, mode, code) => {
      const f = await fixture();
      const a = await seed(f);
      const red = await png(200, 10, 10);
      await run(f, cdn(() => ok(red)).fetch);
      const oldKey = (await row(f, a.id)).storage_key;
      await patch(f, a.id, sql`source_url = ${urlOf('n-' + a.name)}`);
      const net = cdn(
        mode === 'timeout'
          ? () => new Promise<MediaResponse>(() => undefined)
          : mode === 'put'
            ? async () => ok(await png(10, 10, 200))
            : mode,
      );
      const failingStorage = {
        avatarKey: storage.avatarKey.bind(storage),
        deleteObject: storage.deleteObject.bind(storage),
        putObject: async () => {
          throw new MediaStorageError('storage_failed');
        },
      };
      const result = await processDueAvatars(f.tenantId, {
        fetch: net.fetch,
        storage: mode === 'put' ? failingStorage : storage,
        logger,
        ...(mode === 'timeout' ? { timeoutMs: 30 } : {}),
      });
      expect(result).toMatchObject({ claimed: 1, stored: 0, failed: 0, retried: 1 });
      const r = await row(f, a.id);
      expect(r).toMatchObject({ status: 'pending', attempts: 1, last_error: code });
      expect(r.storage_key).toBe(oldKey);
      expect(r.in_secs!).toBeGreaterThan(AVATAR_BACKOFF_MS[0] / 1000 - 10);
      expect(r.in_secs!).toBeLessThanOrEqual(AVATAR_BACKOFF_MS[0] / 1000);
      // Backed off: not due again.
      expect(await run(f, net.fetch)).toMatchObject({ claimed: 0 });
    });

    it('uses the backoff table by attempt and fails for good on the 8th', async () => {
      const f = await fixture();
      const a = await seed(f);
      const net = cdn(() => ({ status: 500, headers: { get: () => null }, body: null }));
      await patch(f, a.id, sql`attempts = 3`);
      await run(f, net.fetch);
      const mid = await row(f, a.id);
      expect(mid).toMatchObject({ status: 'pending', attempts: 4 });
      expect(Math.abs(mid.in_secs! - AVATAR_BACKOFF_MS[3] / 1000)).toBeLessThan(10);
      await patch(f, a.id, sql`attempts = 7, next_attempt_at = NULL`);
      expect(await run(f, net.fetch)).toMatchObject({ failed: 1, retried: 0 });
      expect(await row(f, a.id)).toMatchObject({
        status: 'failed',
        attempts: 8,
        last_error: 'http_error',
        next_attempt_at: null,
      });
    });
  });

  it('two parallel runs fetch each row once; a live lease is skipped, an expired one claimed', async () => {
    const f = await fixture();
    const rows = await Promise.all(Array.from({ length: 6 }, () => seed(f)));
    const leased = await seed(f);
    const expired = await seed(f);
    await patch(f, leased.id, sql`next_attempt_at = now() + interval '1 hour'`);
    await patch(f, expired.id, sql`next_attempt_at = now() - interval '1 second'`);
    const bytes = await png(1, 2, 3);
    const net = cdn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return ok(bytes);
    });
    const [x, y] = await Promise.all([run(f, net.fetch), run(f, net.fetch)]);
    expect(x.claimed + y.claimed).toBe(7);
    expect(x.stored + y.stored).toBe(7);
    for (const r of [...rows, expired])
      expect(net.calls.filter((c) => c === r.url)).toHaveLength(1);
    expect(net.calls).not.toContain(leased.url);
    expect((await row(f, leased.id)).status).toBe('pending');
  });

  it('only touches its tenant and skips avatars of a removed account', async () => {
    const f = await fixture();
    const other = await fixture();
    const mine = await seed(f);
    const theirs = await seed(other);
    const gone = await fixture();
    const goneRow = await seed(gone);
    await withTenant(gone.tenantId, (tx) => markChannelAccountRemoved(tx, gone.accountId));
    const net = cdn(async () => ok(await png(9, 9, 9)));
    expect(await run(f, net.fetch)).toMatchObject({ claimed: 1, stored: 1 });
    expect(net.calls).toEqual([mine.url]);
    expect((await row(other, theirs.id)).status).toBe('pending');
    expect(await run(gone, net.fetch)).toMatchObject({ claimed: 0 });
    expect((await row(gone, goneRow.id)).status).toBe('pending');
  });

  it('logs ids and codes only: no URL, key or uid', async () => {
    logs.length = 0;
    const f = await fixture();
    const a = await seed(f, `uid${uuidv7().replaceAll('-', '')}`);
    const b = await seed(f, undefined, 'https://evil.example.com/a.jpg');
    await run(f, cdn(() => ({ status: 500, headers: { get: () => null }, body: null })).fetch);
    const text = logs.join('');
    expect(text).toContain('avatar.retry');
    expect(text).toContain('avatar.failed');
    expect(text).toContain(a.id);
    expect(text).toContain(b.id);
    for (const secret of ['https://', 'zdn', 'zadn', 'tenants/', a.name, 'evil.example.com'])
      expect(text).not.toContain(secret);
  });

  it('the job handler runs a batch and registers under the catalogue type', async () => {
    const f = await fixture();
    await seed(f);
    const handlers = avatarFetchHandlers({
      fetch: cdn(async () => ok(await png(5, 5, 5))).fetch,
      storage,
    });
    const handler = handlers['channel.avatar_fetch']![1] as {
      run(data: Record<string, unknown>, job: unknown): Promise<void>;
    };
    let delayed = false;
    await handler.run(
      {},
      {
        tenantId: f.tenantId,
        jobId: uuidv7(),
        delay: async () => {
          delayed = true;
          throw new Error('delayed');
        },
      },
    );
    expect(delayed).toBe(false);
  });
});
