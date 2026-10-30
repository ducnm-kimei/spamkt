// Tenant auth wiring (S1-07i, APP_ROLE=api: createApp imports it; createApp registers AuthGuard).
// The limiter's own ioredis client (AUTH_REDIS_OPTIONS, 250 ms per call) connects lazily, so
// building the app opens nothing; its error events are dropped (a failed call is LoginLimiterError,
// 503 fail closed; driver errors may quote hosts). Disconnected with the application.
import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { OTP_MAX_RESENDS, OTP_RESEND_WINDOW_SECONDS } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PermissionChanges } from '../rbac/permission-change.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { AuthController } from './auth.controller.js';
import { CredentialLinkService } from './credential-link.service.js';
import { CredentialTokenController } from './credential-token.controller.js';
import {
  CREDENTIAL_TOKEN_LIMITER,
  CredentialTokenConsumeService,
} from './credential-token-consume.service.js';
import { AUTH_REDIS_OPTIONS, LoginLimiter, PASSWORD_CHANGE_LIMITER } from './login-limiter.js';
import { LoginService } from './login.service.js';
import { MeSessionsController } from './me-sessions.controller.js';
import { type OtpChannel, unavailableOtpChannel } from './otp-channel.js';
import { LoginOtpSettingsController } from './login-otp-settings.controller.js';
import { LOGIN_OTP_CHANNEL, LoginOtpSettingsService } from './login-otp-settings.service.js';
import { OtpController } from './otp.controller.js';
import { OtpService } from './otp.service.js';
import { PasswordChangeController } from './password-change.controller.js';
import { PasswordChangeService } from './password-change.service.js';
import { PasswordService } from './password.service.js';
import { SessionManagementService } from './session-management.service.js';
import { SessionService } from './session.service.js';
import { UserSecurityController } from './user-security.controller.js';
import { UserSessionsController } from './user-sessions.controller.js';
import { UserStatusService } from './user-status.service.js';

/** The per-user `otp_resend` limiter (OTP_MAX_RESENDS per window), shared in shape by OtpService
 * and LoginService: both draw on the same Redis keys, so a user's sends are bounded together. */
const otpResendLimiter = (redis: Redis, auth: NonNullable<ApiConfig['auth']>) =>
  new LoginLimiter(
    redis,
    {
      ...auth,
      ipLimit: { maxFailures: OTP_MAX_RESENDS, windowSeconds: OTP_RESEND_WINDOW_SECONDS },
    },
    'otp_resend',
  );

export const AUTH_REDIS = Symbol('AUTH_REDIS');
/** The runtime OtpChannel: unavailable until a real one is approved (Q-05); tests build their own. */
export const OTP_CHANNEL = Symbol('OTP_CHANNEL');

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [
    AuthController,
    OtpController,
    LoginOtpSettingsController,
    MeSessionsController,
    UserSessionsController,
    UserSecurityController,
    PasswordChangeController,
    CredentialTokenController,
  ],
  providers: [
    PasswordService,
    {
      provide: SessionManagementService,
      inject: [AuditWriter],
      useFactory: (audit: AuditWriter) => new SessionManagementService(audit),
    },
    {
      provide: PASSWORD_CHANGE_LIMITER,
      inject: [AUTH_REDIS, API_CONFIG],
      useFactory: (redis: Redis, config: ApiConfig) =>
        new LoginLimiter(redis, config.auth!, 'password'),
    },
    {
      provide: CREDENTIAL_TOKEN_LIMITER,
      inject: [AUTH_REDIS, API_CONFIG],
      useFactory: (redis: Redis, config: ApiConfig) =>
        new LoginLimiter(redis, config.auth!, 'credential'),
    },
    CredentialTokenConsumeService,
    {
      provide: PasswordChangeService,
      inject: [PasswordService, AuditWriter, API_CONFIG],
      useFactory: (passwords: PasswordService, audit: AuditWriter, config: ApiConfig) =>
        new PasswordChangeService({ passwords, audit, lockout: config.auth!.lockout }),
    },
    {
      provide: UserStatusService,
      inject: [PermissionChanges, AuditWriter],
      useFactory: (changes: PermissionChanges, audit: AuditWriter) =>
        new UserStatusService(changes, audit),
    },
    {
      provide: CredentialLinkService,
      inject: [AuditWriter],
      useFactory: (audit: AuditWriter) => new CredentialLinkService(audit),
    },
    {
      provide: AUTH_REDIS,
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
    { provide: OTP_CHANNEL, useValue: unavailableOtpChannel satisfies OtpChannel },
    { provide: LOGIN_OTP_CHANNEL, useExisting: OTP_CHANNEL },
    LoginOtpSettingsService,
    {
      provide: OtpService,
      inject: [AUTH_REDIS, AuditWriter, API_CONFIG, OTP_CHANNEL],
      useFactory: (redis: Redis, audit: AuditWriter, config: ApiConfig, channel: OtpChannel) => {
        const auth = config.auth!;
        return new OtpService({
          limiter: new LoginLimiter(redis, auth, 'otp'),
          resendLimiter: otpResendLimiter(redis, auth),
          channel,
          audit,
          auth,
        });
      },
    },
    {
      provide: LoginService,
      inject: [PasswordService, AUTH_REDIS, AuditWriter, API_CONFIG, OtpService],
      useFactory: (
        passwords: PasswordService,
        redis: Redis,
        audit: AuditWriter,
        config: ApiConfig,
        otp: OtpService,
      ) => {
        const auth = config.auth!;
        return new LoginService({
          passwords,
          limiter: new LoginLimiter(redis, auth),
          audit,
          auth,
          otp,
          otpUserLimiter: otpResendLimiter(redis, auth),
        });
      },
    },
    {
      provide: SessionService,
      inject: [AuditWriter, API_CONFIG],
      useFactory: (audit: AuditWriter, config: ApiConfig) =>
        new SessionService({ audit, auth: config.auth! }),
    },
  ],
  exports: [CredentialLinkService],
})
export class AuthModule implements OnApplicationShutdown {
  constructor(@Inject(AUTH_REDIS) private readonly redis: Redis) {}

  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
