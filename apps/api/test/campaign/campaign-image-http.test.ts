// US-CMP-26 over HTTP: upload one image for a branch, attach/replace/remove it on a broadcast
// under the campaign's own permission, version and approval rules. Real server + Compose
// Postgres/MinIO, no Zalo.
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_CAMPAIGN_IMAGE_BYTES } from '@spamkt/shared';
import { resolveCampaignImage } from '../../src/modules/campaign/campaign-image.js';
import { MediaStorageError } from '../../src/platform/storage/media-storage.js';
import { send } from '../support/http.js';
import { GIF_1X1, PNG_1X1 } from '../support/images.js';
import { mediaStorageFixture } from '../support/media-storage.js';
import { codeOf, json } from '../support/session-http.js';
import { type Campaign, type Key, transitionWorld } from './campaign-transitions.fixture.js';

let w: Awaited<ReturnType<typeof transitionWorld>>;
const { storage } = mediaStorageFixture();
beforeAll(async () => {
  w = await transitionWorld();
}, 60_000);
afterAll(async () => {
  await w.close();
});

const upload = (key: Key, branchId: string, bytes: Buffer, type = 'image/png') => {
  const host = `${w.hostOf(key)}:${w.server.port}`;
  return send(w.server.port, 'POST', host, `/campaigns/images?branchId=${branchId}`, {
    body: bytes,
    headers: { 'content-type': type },
    lines: [['authorization', `Bearer ${w.actors[key].token}`]],
  });
};
const uploaded = async (key: Key = 'ma', branchId = w.A, bytes = PNG_1X1) => {
  const r = await upload(key, branchId, bytes);
  expect(r.status, r.text).toBe(201);
  return (json(r.text) as { imageId: string }).imageId;
};
type WithImage = Campaign & { image: Record<string, unknown> | null };
const patch = async (c: Campaign, body: Record<string, unknown>, key: Key = 'ma') => {
  const r = await w.call(key, 'PATCH', `/campaigns/${c.id}`, { version: c.version, ...body });
  expect(r.status, r.text).toBe(200);
  return json(r.text) as unknown as WithImage;
};
const storedKey = async (id: string) =>
  (
    await w.rows<{ key: string | null }>(sql`SELECT image_key AS key FROM campaigns
    WHERE id = ${id}::uuid`)
  )[0]!.key;
const audits = async (id: string) =>
  w.rows<{ payload: string }>(sql`SELECT payload::text AS payload FROM outbox_events
    WHERE payload::text LIKE ${`%${id}%`} AND payload::text LIKE '%campaign.config_changed%'`);

describe('POST /campaigns/images', () => {
  it('stores a JPEG without its metadata under the tenant campaign prefix', async () => {
    const jpeg = await sharp({
      create: { width: 8, height: 4, channels: 3, background: '#c33' },
    })
      .withExif({ IFD0: { Copyright: 'secret-place' } })
      .jpeg()
      .toBuffer();
    expect(jpeg.includes('secret-place')).toBe(true);
    const r = await upload('ma', w.A, jpeg, 'image/jpeg');
    expect(r.status, r.text).toBe(201);
    const body = json(r.text) as { imageId: string; sizeBytes: number };
    expect(body).toMatchObject({ mimeType: 'image/jpeg', width: 8, height: 4 });
    const bytes = await storage.getObject(
      w.tenant,
      storage.campaignImageKey(w.tenant, w.A, body.imageId),
    );
    expect(bytes.byteLength).toBe(body.sizeBytes);
    expect(Buffer.from(bytes).includes('secret-place')).toBe(false);
    expect((await sharp(bytes).metadata()).exif).toBeUndefined();
  });

  it('refuses by content: not an image, GIF, a broken PNG and over 5 MB', async () => {
    const cases = [
      [Buffer.from('not an image'), 415],
      [GIF_1X1, 415],
      [PNG_1X1.subarray(0, 20), 400],
      [Buffer.alloc(MAX_CAMPAIGN_IMAGE_BYTES + 1, 1), 413],
    ] as const;
    for (const [bytes, status] of cases)
      expect((await upload('ma', w.A, bytes)).status, String(status)).toBe(status);
  });

  it('needs campaign.create on that branch: 403 without it, 404 outside scope or tenant', async () => {
    expect((await upload('sa', w.A, PNG_1X1)).status).toBe(403);
    expect((await upload('ma', w.B, PNG_1X1)).status).toBe(404);
    expect((await upload('foreign', w.A, PNG_1X1)).status).toBe(404);
    expect((await upload('ma', 'x', PNG_1X1)).status).toBe(400);
  });
});

describe('campaign image on create, edit and view', () => {
  it('creates with the image and serves its signed link only in scope', async () => {
    const imageId = await uploaded();
    const c = (await w.create('ma', { imageId })) as WithImage;
    expect(c.image).toEqual({
      mimeType: 'image/png',
      sizeBytes: expect.any(Number),
      width: 1,
      height: 1,
    });
    expect(JSON.stringify(c)).not.toContain(imageId);
    const link = await w.call('ma', 'GET', `/campaigns/${c.id}/image`);
    expect(link.status, link.text).toBe(200);
    expect((json(link.text) as { url: string }).url).toContain(imageId);
    expect((await w.call('mb', 'GET', `/campaigns/${c.id}/image`)).status).toBe(404);
    expect((await w.call('foreign', 'GET', `/campaigns/${c.id}/image`)).status).toBe(404);
    expect((await w.call('sa', 'GET', `/campaigns/${c.id}/image`)).status).toBe(403);
    const plain = (await w.create()) as WithImage;
    expect(plain.image).toBeNull();
    expect((await w.call('ma', 'GET', `/campaigns/${plain.id}/image`)).status).toBe(404);
  });

  it("refuses another branch's, another tenant's or an unknown image id", async () => {
    const c = await w.create();
    for (const imageId of [await uploaded('owner', w.B), uuidv7()]) {
      const r = await w.call('ma', 'PATCH', `/campaigns/${c.id}`, { version: c.version, imageId });
      expect(codeOf(r)).toBe('422 CAMPAIGN_IMAGE_UNAVAILABLE');
    }
    expect(await storedKey(c.id)).toBeNull();
  });

  it('replaces and removes it, audited as changed with no key or file name', async () => {
    const [first, second] = [await uploaded(), await uploaded()];
    let c = (await w.create('ma', { imageId: first })) as WithImage;
    const same = await patch(c, { imageId: first });
    expect(same.version).toBe(c.version);
    c = await patch(c, { imageId: second });
    expect(await storedKey(c.id)).toContain(second);
    c = await patch(c, { imageId: null });
    expect(c.image).toBeNull();
    expect(await storedKey(c.id)).toBeNull();
    const events = await audits(c.id);
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e.payload).toContain('"image": "changed"');
      for (const secret of [first, second, 'tenants/']) expect(e.payload).not.toContain(secret);
    }
    // A change of text alone keeps the image.
    c = await patch(c, { imageId: first });
    c = await patch(c, { template: 'Chào {ten_khach}' });
    expect(c.image).not.toBeNull();
  });

  it('an image change on a paused campaign goes back to approval', async () => {
    const c = await w.create('ma', { imageId: await uploaded() });
    await w.force(c.id, 'paused');
    const after = await patch(c, { imageId: null });
    expect(after).toMatchObject({ status: 'pending_approval', editedSinceApproval: true });
    const r = await w.call('ma', 'PATCH', `/campaigns/${c.id}`, {
      version: after.version,
      imageId: await uploaded(),
    });
    expect(codeOf(r)).toBe('409 INVALID_TRANSITION');
  });

  it('stays text-only for continuous kinds: API 400 and database CHECK', async () => {
    const body = {
      name: 'Sinh nhật',
      branchId: w.A,
      channelAccountId: w.accA,
      kind: 'event',
      trigger: { type: 'birthday' },
      steps: [{ delayDays: 0, template: 'Chúc mừng' }],
      endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    };
    const refused = await w.call('ma', 'POST', '/campaigns', {
      ...body,
      imageId: await uploaded(),
    });
    expect(refused.status, refused.text).toBe(400);
    const made = await w.call('ma', 'POST', '/campaigns', body);
    expect(made.status, made.text).toBe(201);
    const c = json(made.text) as unknown as Campaign;
    expect(c).not.toHaveProperty('image');
    const patched = await w.call('ma', 'PATCH', `/campaigns/${c.id}`, {
      version: c.version,
      imageId: await uploaded(),
    });
    expect(patched.status, patched.text).toBe(400);
    await expect(
      w.exec(
        `UPDATE campaigns SET image_key = $2, image_mime = 'image/png', image_size = 1,
           image_width = 1, image_height = 1 WHERE id = $1`,
        [c.id, storage.campaignImageKey(w.tenant, w.A, uuidv7())],
      ),
    ).rejects.toThrow(/campaigns_image_broadcast/);
  });
});

describe('reading the stored image back', () => {
  const storageFailing = (error: Error) => ({
    campaignImageKey: () => 'key',
    putObject: () => Promise.reject(error),
    createReadUrl: () => Promise.reject(error),
    getObject: () => Promise.reject(error),
  });
  const resolve = (error: Error) =>
    resolveCampaignImage(storageFailing(error), w.tenant, w.A, uuidv7());

  it('is 503 for a transient storage failure and 422 only for a missing object', async () => {
    await expect(resolve(new MediaStorageError('storage_failed'))).rejects.toMatchObject({
      status: 503,
    });
    await expect(resolve(new MediaStorageError('storage_failed', true))).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      storage.getObject(w.tenant, storage.campaignImageKey(w.tenant, w.A, uuidv7())),
    ).rejects.toMatchObject({ code: 'storage_failed', missing: true });
  });
});
