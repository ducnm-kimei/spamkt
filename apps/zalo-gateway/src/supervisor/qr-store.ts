// QR images live only in memory and in an expiring Redis value; callers log failures by code.
import { zaloQrKey, zaloQrValueSchema } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import type { CredentialScope } from '../session/credentials.js';
import { MAX_QR_TTL_MS } from '../session/ipc.js';
export class QrStore {
  constructor(
    private readonly redis: Pick<Redis, 'set' | 'del'>,
    private readonly now = Date.now,
  ) {}
  async put(scope: CredentialScope, qr: { image: string; expiresAt: string }): Promise<void> {
    const value = zaloQrValueSchema.parse({ tenantId: scope.tenantId, ...qr });
    const ttl = Math.min(Date.parse(value.expiresAt) - this.now(), MAX_QR_TTL_MS);
    if (ttl > 0)
      await this.redis.set(zaloQrKey(scope.channelAccountId), JSON.stringify(value), 'PX', ttl);
  }
  async clear(scope: CredentialScope): Promise<void> {
    await this.redis.del(zaloQrKey(scope.channelAccountId));
  }
}
