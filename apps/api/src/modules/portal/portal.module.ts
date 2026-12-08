import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { AUTH_REDIS_OPTIONS } from '../auth/login-limiter.js';
import { PortalPublicLimiter } from './public/portal-public-limiter.js';
import { PortalPublicService } from './public/portal-public.service.js';
import { PortalPublicController } from './public/portal-public.controller.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { PortalSettingsController } from './portal-settings.controller.js';
import { PortalSettingsService } from './portal-settings.service.js';
import { PortalAssetsController } from './portal-assets.controller.js';
import { PortalAssetsService } from './portal-assets.service.js';

const PORTAL_PUBLIC_REDIS = Symbol('PORTAL_PUBLIC_REDIS');

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [PortalSettingsController, PortalAssetsController, PortalPublicController],
  providers: [
    PortalSettingsService,
    PortalAssetsService,
    BrandingStorage,
    PortalPublicService,
    {
      provide: PORTAL_PUBLIC_REDIS,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) => {
        const redis = new Redis({
          ...redisOptions(config.redis),
          ...AUTH_REDIS_OPTIONS,
          lazyConnect: true,
        });
        redis.on('error', () => undefined);
        return redis;
      },
    },
    {
      provide: PortalPublicLimiter,
      inject: [PORTAL_PUBLIC_REDIS, API_CONFIG],
      useFactory: (redis: Redis, config: ApiConfig) =>
        new PortalPublicLimiter(redis, config.auth!.jwtSecret, config.portalPublicRateLimits!),
    },
  ],
})
export class PortalModule implements OnApplicationShutdown {
  constructor(@Inject(PORTAL_PUBLIC_REDIS) private readonly redis: Redis) {}
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
