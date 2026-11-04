import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it, vi } from 'vitest';
import { zaloQrKey } from '@spamkt/shared';
import {
  ChannelQrReader,
  ChannelQrUnavailableError,
} from '../../src/modules/channel/channel-qr.js';

const tenantId = uuidv7();
const id = uuidv7();
const now = Date.parse('2026-11-05T00:00:00Z');
const valid = {
  tenantId,
  image: 'iVBORw0KGgo' + 'A'.repeat(64),
  expiresAt: new Date(now + 1000).toISOString(),
};
const reader = (raw: string | null) =>
  new ChannelQrReader({ get: vi.fn().mockResolvedValue(raw) }, () => now);

describe('ChannelQrReader', () => {
  it('reads the account key and accepts a case-insensitive tenant match', async () => {
    const get = vi.fn().mockResolvedValue(JSON.stringify(valid));
    expect(await new ChannelQrReader({ get }, () => now).read(tenantId.toUpperCase(), id)).toEqual({
      image: valid.image,
      expiresAt: valid.expiresAt,
    });
    expect(get).toHaveBeenCalledWith(zaloQrKey(id));
  });
  it.each([
    ['missing', null],
    ['malformed JSON', '{'],
    ['invalid schema', JSON.stringify({ ...valid, image: 'invalid' })],
    ['foreign tenant', JSON.stringify({ ...valid, tenantId: uuidv7() })],
    ['expired', JSON.stringify({ ...valid, expiresAt: new Date(now - 1).toISOString() })],
    ['expiry boundary', JSON.stringify({ ...valid, expiresAt: new Date(now).toISOString() })],
  ])('returns null for %s', async (_name, raw) => {
    expect(await reader(raw).read(tenantId, id)).toBeNull();
  });
  it('replaces Redis failures with a fixed error without a cause', async () => {
    const qr = new ChannelQrReader({
      get: vi.fn().mockRejectedValue(new Error('private details')),
    });
    const failure = await qr.read(tenantId, id).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChannelQrUnavailableError);
    expect(failure).toMatchObject({
      code: 'CHANNEL_QR_UNAVAILABLE',
      message: 'CHANNEL_QR_UNAVAILABLE',
    });
    expect(failure).not.toHaveProperty('cause');
  });
});
