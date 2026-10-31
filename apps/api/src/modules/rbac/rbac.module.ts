// RBAC wiring (S1-08h, APP_ROLE=api: createApp imports it and registers PermissionGuard after
// AuthGuard with this module's PermissionsService). The permission cache has its own lazy ioredis
// client (createPermissionCacheRedis: fail fast, no offline queue, errors dropped), so building the
// app opens nothing; it is disconnected with the application. The cache warns through the API
// logger (oversize entries); PermissionChanges logs failed post-commit deletions the same way.
// MeController (S1-08i): GET /api/me. Role reads (S1-14b): /api/permissions, /api/roles.
import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { AppLogger } from '@spamkt/logger';
import type { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { LOGGER } from '../../platform/logger/http-logging.js';
import { AuditModule } from '../audit/audit.module.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { MeController } from './me.controller.js';
import { PermissionsController } from './permissions.controller.js';
import { RolesController } from './roles.controller.js';
import { createPermissionCacheRedis, PermissionCache } from './permission-cache.js';
import { PermissionChanges } from './permission-change.js';
import { RolesService } from './roles.service.js';
import { PermissionsService } from './permissions.service.js';

export const PERMISSION_CACHE_REDIS = Symbol('PERMISSION_CACHE_REDIS');

@Module({
  imports: [AuditModule],
  controllers: [MeController, PermissionsController, RolesController],
  providers: [
    {
      provide: PERMISSION_CACHE_REDIS,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) => createPermissionCacheRedis(config.redis),
    },
    {
      provide: PermissionCache,
      inject: [PERMISSION_CACHE_REDIS, LOGGER],
      useFactory: (redis: Redis, logger: AppLogger) => new PermissionCache(redis, { logger }),
    },
    {
      provide: PermissionsService,
      inject: [PermissionCache],
      useFactory: (cache: PermissionCache) => new PermissionsService(cache),
    },
    RolesService,
    {
      provide: PermissionChanges,
      inject: [PermissionCache, AuditWriter, LOGGER],
      useFactory: (cache: PermissionCache, audit: AuditWriter, logger: AppLogger) =>
        new PermissionChanges(cache, audit, logger),
    },
  ],
  exports: [PermissionsService, PermissionChanges, RolesService],
})
export class RbacModule implements OnApplicationShutdown {
  constructor(@Inject(PERMISSION_CACHE_REDIS) private readonly redis: Redis) {}

  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
