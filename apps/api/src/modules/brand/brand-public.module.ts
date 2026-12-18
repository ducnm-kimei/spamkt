import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { AUTH_REDIS_OPTIONS } from '../auth/login-limiter.js';
import { PortalPublicLimiter } from '../portal/public/portal-public-limiter.js';
import { BrandPublicController } from './brand-public.controller.js';
import { BrandPublicService } from './brand-public.service.js';

const BRAND_PUBLIC_REDIS = Symbol('BRAND_PUBLIC_REDIS');

@Module({
  controllers: [BrandPublicController],
  providers: [
    BrandPublicService,
    BrandingStorage,
    {
      provide: BRAND_PUBLIC_REDIS,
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
      inject: [BRAND_PUBLIC_REDIS, API_CONFIG],
      useFactory: (redis: Redis, config: ApiConfig) =>
        new PortalPublicLimiter(
          redis,
          config.auth!.jwtSecret,
          config.brandPublicRateLimits!,
          'brand',
        ),
    },
  ],
})
export class BrandPublicModule implements OnApplicationShutdown {
  constructor(@Inject(BRAND_PUBLIC_REDIS) private readonly redis: Redis) {}
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
