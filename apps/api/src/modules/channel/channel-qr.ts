import type { Redis, RedisOptions } from 'ioredis';
import { type ChannelAccountQr, zaloQrKey, zaloQrValueSchema } from '@spamkt/shared';

// Same bounds as AUTH_REDIS_OPTIONS: queued reads must also fail promptly during reconnects.
export const CHANNEL_REDIS_OPTIONS = {
  commandTimeout: 250,
  connectTimeout: 1_000,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: true,
} as const satisfies RedisOptions;

export class ChannelQrUnavailableError extends Error {
  readonly code = 'CHANNEL_QR_UNAVAILABLE';
  constructor() {
    super('CHANNEL_QR_UNAVAILABLE');
  }
}

export class ChannelQrReader {
  constructor(
    private readonly redis: Pick<Redis, 'get'>,
    private readonly now: () => number = Date.now,
  ) {}

  async read(tenantId: string, channelAccountId: string): Promise<ChannelAccountQr['qr']> {
    let raw: string | null;
    try {
      raw = await this.redis.get(zaloQrKey(channelAccountId));
    } catch {
      throw new ChannelQrUnavailableError();
    }
    if (raw === null) return null;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return null;
    }
    const parsed = zaloQrValueSchema.safeParse(json);
    if (!parsed.success) return null;
    const value = parsed.data;
    if (
      value.tenantId.toLowerCase() !== tenantId.toLowerCase() ||
      Date.parse(value.expiresAt) <= this.now()
    )
      return null;
    return { image: value.image, expiresAt: value.expiresAt };
  }
}
