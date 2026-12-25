// S2-11: HTTP-only owner API, with a separate lazy, bounded QR Redis reader.
import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { ChannelAccountController } from './channel-account.controller.js';
import { ChannelHealthController } from './channel-health.controller.js';
import { ChannelHealthService } from './channel-health.service.js';
import { ChannelAccountService } from './channel-account.service.js';
import { ChannelQrReader, CHANNEL_REDIS_OPTIONS } from './channel-qr.js';
import { PhoneLookupClient } from './phone-lookup.client.js';

export const CHANNEL_REDIS = Symbol('CHANNEL_REDIS');

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [ChannelHealthController, ChannelAccountController],
  providers: [
    { provide: ChannelHealthService, useFactory: () => new ChannelHealthService() },
    {
      provide: CHANNEL_REDIS,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) => {
        const redis = new Redis({
          ...redisOptions(config.redis),
          ...CHANNEL_REDIS_OPTIONS,
          lazyConnect: true,
        });
        redis.on('error', () => undefined);
        return redis;
      },
    },
    {
      provide: ChannelQrReader,
      inject: [CHANNEL_REDIS],
      useFactory: (redis: Redis) => new ChannelQrReader(redis),
    },
    {
      provide: ChannelAccountService,
      inject: [AuditWriter, API_CONFIG, ChannelQrReader],
      useFactory: (audit: AuditWriter, config: ApiConfig, reader: ChannelQrReader) =>
        new ChannelAccountService(audit, config, reader),
    },
    // S11-01c: for server code that checked the account itself (S34-02b: ChatModule's staff lookup).
    {
      provide: PhoneLookupClient,
      inject: [CHANNEL_REDIS],
      useFactory: (redis: Redis) => new PhoneLookupClient(redis),
    },
  ],
  exports: [PhoneLookupClient, CHANNEL_REDIS],
})
export class ChannelModule implements OnApplicationShutdown {
  constructor(@Inject(CHANNEL_REDIS) private readonly redis: Redis) {}

  // As in AuthModule: disconnect also closes a lazy client without opening a socket.
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
