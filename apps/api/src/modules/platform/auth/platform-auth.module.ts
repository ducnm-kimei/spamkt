// Super Admin auth wiring (S1-15m; US-ADM-01, Q-16 (a); CLAUDE.md invariants 1 (exception 3), 7, 8),
// imported by createApp only with the platform guard (same settings). Shared with the tenant login:
// the process-wide argon2 bound (its own reserved PLATFORM_ARGON2_SLOTS: tenant floods never
// starve it) and the AUTH_* lockout and IP-limit thresholds. Own:
// the limiter (namespace `platform`, HMAC key from the platform signing secret, its own lazy Redis
// client whose errors are dropped as AuthModule's: LoginLimiterError, 503), the token service and
// the TOTP keys. An unusable TOTP key or a failed best-effort step is logged as a fixed code only.
import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { type AppLogger, LOG } from '@spamkt/logger';
import { Redis } from 'ioredis';
import {
  API_CONFIG,
  type ApiConfig,
  redisOptions,
} from '../../../platform/config/config.module.js';
import { LOGGER } from '../../../platform/logger/http-logging.js';
import { AUTH_REDIS_OPTIONS, LoginLimiter } from '../../auth/login-limiter.js';
import { PLATFORM_ARGON2_SLOTS } from '../../auth/login.service.js';
import { PasswordService } from '../../auth/password.service.js';
import { PlatformAuditWriter } from '../audit/platform-audit-writer.js';
import { PlatformAuthController } from './platform-auth.controller.js';
import { PlatformLoginService } from './login.service.js';
import { ConfigPlatformKeyProvider } from './platform-key-provider.js';
import { PlatformTokenService } from './platform-token.service.js';
import { PlatformSessionService } from './session.service.js';
import { TotpService } from './totp.service.js';

export const PLATFORM_AUTH_REDIS = Symbol('PLATFORM_AUTH_REDIS');

@Module({
  controllers: [PlatformAuthController],
  providers: [
    PasswordService,
    PlatformAuditWriter,
    {
      provide: PLATFORM_AUTH_REDIS,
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
      provide: PlatformLoginService,
      inject: [PasswordService, PLATFORM_AUTH_REDIS, PlatformAuditWriter, API_CONFIG, LOGGER],
      useFactory: (
        passwords: PasswordService,
        redis: Redis,
        audit: PlatformAuditWriter,
        config: ApiConfig,
        logger: AppLogger,
      ) => {
        const { auth, platformAuth } = config;
        const { jwtSecret } = platformAuth!;
        return new PlatformLoginService({
          passwords,
          totp: new TotpService(new ConfigPlatformKeyProvider(config)),
          limiter: new LoginLimiter(redis, { ipLimit: auth!.ipLimit, jwtSecret }, 'platform'),
          audit,
          tokens: new PlatformTokenService(config),
          sessions: platformAuth!,
          lockout: auth!.lockout,
          slots: PLATFORM_ARGON2_SLOTS,
          onBestEffortFailure: (code) => logger.warn(LOG.platformAuthDegraded, { code }),
          onConfigError: (code) => logger.error(LOG.platformAuthDegraded, { code }),
        });
      },
    },
    {
      provide: PlatformSessionService,
      inject: [PlatformAuditWriter, API_CONFIG],
      useFactory: (audit: PlatformAuditWriter, config: ApiConfig) =>
        new PlatformSessionService({ audit, auth: config.platformAuth! }),
    },
  ],
})
export class PlatformAuthModule implements OnApplicationShutdown {
  constructor(@Inject(PLATFORM_AUTH_REDIS) private readonly redis: Redis) {}

  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
