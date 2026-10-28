// Super Admin auth wiring (S1-15m; US-ADM-01, Q-16 (a); CLAUDE.md invariants 1 (exception 3), 7, 8).
// createApp imports it only when the platform guard exists (platform auth settings and
// PLATFORM_HOST): without them neither these routes nor the guard exist, and /platform/* is 404.
// Shared with the tenant login: the process-wide argon2 slots (ARGON2_SLOTS: one budget for both
// logins), the AUTH_* lockout and IP-limit thresholds. Own: the limiter (namespace `platform`, its
// HMAC key derived from the platform signing secret, its own lazily connected Redis client, errors
// dropped as AuthModule's: a failed call is LoginLimiterError, 503 fail closed), the token service
// (platform key), the TOTP key provider and the platform audit writer. A TOTP key that cannot be
// used (unknown version) and a failed best-effort step are logged as a fixed code, nothing else.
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
import { ARGON2_SLOTS } from '../../auth/login.service.js';
import { PasswordService } from '../../auth/password.service.js';
import { PlatformAuditWriter } from '../audit/platform-audit-writer.js';
import { PlatformAuthController } from './platform-auth.controller.js';
import { PlatformLoginService } from './login.service.js';
import { PLATFORM_KEY_PROVIDER, PlatformKeyProvider } from './platform-key-provider.js';
import { PlatformTokenService } from './platform-token.service.js';
import { PlatformSessionService } from './session.service.js';
import { TotpService } from './totp.service.js';

export const PLATFORM_AUTH_REDIS = Symbol('PLATFORM_AUTH_REDIS');

@Module({
  controllers: [PlatformAuthController],
  providers: [
    PasswordService,
    PlatformAuditWriter,
    PlatformTokenService,
    PLATFORM_KEY_PROVIDER,
    {
      provide: TotpService,
      inject: [PlatformKeyProvider],
      useFactory: (keys: PlatformKeyProvider) => new TotpService(keys),
    },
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
      inject: [
        PasswordService,
        TotpService,
        PLATFORM_AUTH_REDIS,
        PlatformAuditWriter,
        PlatformTokenService,
        API_CONFIG,
        LOGGER,
      ],
      useFactory: (
        passwords: PasswordService,
        totp: TotpService,
        redis: Redis,
        audit: PlatformAuditWriter,
        tokens: PlatformTokenService,
        config: ApiConfig,
        logger: AppLogger,
      ) => {
        const auth = config.auth!;
        const platformAuth = config.platformAuth!;
        const limiter = new LoginLimiter(
          redis,
          { ipLimit: auth.ipLimit, jwtSecret: platformAuth.jwtSecret },
          'platform',
        );
        return new PlatformLoginService({
          passwords,
          totp,
          limiter,
          audit,
          tokens,
          sessions: platformAuth,
          lockout: auth.lockout,
          slots: ARGON2_SLOTS,
          onBestEffortFailure: (code) => logger.warn(LOG.requestFailed, { code }),
          onConfigError: (code) => logger.error(LOG.requestFailed, { code }),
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
