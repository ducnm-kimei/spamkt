import type { KeyObject } from 'node:crypto';
import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { CryptoModule } from '../../platform/crypto/crypto.module.js';
import { PasswordService } from '../auth/password.service.js';
import { AUTH_REDIS_OPTIONS } from '../auth/login-limiter.js';
import { PortalPublicLimiter } from './public/portal-public-limiter.js';
import { PortalPublicService } from './public/portal-public.service.js';
import { PortalPublicController } from './public/portal-public.controller.js';
import { BrandIconService } from '../tenant/brand-icon.service.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { ClinicalStorage } from '../../platform/storage/clinical-storage.js';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { BookingModule } from '../booking/booking.module.js';
import { PortalBookingController } from './booking/portal-booking.controller.js';
import { PortalBookingService } from './booking/portal-booking.service.js';
import { PortalClinicalController } from './clinical/portal-clinical.controller.js';
import { PortalClinicalService } from './clinical/portal-clinical.service.js';
import { PortalPackagesController } from './packages/portal-packages.controller.js';
import { PortalPackagesService } from './packages/portal-packages.service.js';
import { PortalSettingsController } from './portal-settings.controller.js';
import { PortalSettingsService } from './portal-settings.service.js';
import { PortalAssetsController } from './portal-assets.controller.js';
import { PortalAssetsService } from './portal-assets.service.js';
import { CustomerAuthController } from './auth/customer-auth.controller.js';
import { CustomerAuthService, PORTAL_PROOF_KEY } from './auth/customer-auth.service.js';
import { CustomerMeBillingController } from './me/customer-me-billing.controller.js';
import { CustomerMeBillingService } from './me/customer-me-billing.service.js';
import { PortalPushController } from './push/portal-push.controller.js';
import { CustomerPushService } from './push/customer-push.service.js';
import { CustomerPortalStaffController } from './staff/customer-portal-staff.controller.js';
import { CustomerPortalStaffService } from './staff/customer-portal-staff.service.js';
import { ConversationPortalCodeController } from './staff/conversation-portal-code.controller.js';
import {
  ConversationPortalCodeService,
  PortalCodeDeliverer,
} from './staff/conversation-portal-code.service.js';
import { PORTAL_AUTH_START_DISPATCHER } from './auth/auth-start-dispatcher.js';
import { RemoteCodeDispatcher } from './auth/remote-code-dispatcher.js';
import type { AppLogger } from '@spamkt/logger';
import { LOGGER } from '../../platform/logger/http-logging.js';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { ChannelModule } from '../channel/channel.module.js';
import { PhoneLookupClient } from '../channel/phone-lookup.client.js';
import { customerProofKey } from './auth/customer-proof-crypto.js';
import { CustomerSessionGuard } from './auth/customer-session.guard.js';
import { PortalAuthLimiter } from './auth/portal-auth-limiter.js';

const PORTAL_PUBLIC_REDIS = Symbol('PORTAL_PUBLIC_REDIS');

@Module({
  imports: [AuditModule, RbacModule, CryptoModule, ChannelModule, BookingModule],
  controllers: [
    PortalSettingsController,
    PortalAssetsController,
    PortalPublicController,
    CustomerAuthController,
    CustomerPortalStaffController,
    ConversationPortalCodeController,
    PortalBookingController,
    PortalClinicalController,
    PortalPackagesController,
    PortalPushController,
    CustomerMeBillingController,
  ],
  providers: [
    PortalSettingsService,
    BrandIconService,
    PortalAssetsService,
    BrandingStorage,
    ClinicalStorage,
    PortalPublicService,
    PasswordService,
    CustomerAuthService,
    CustomerPortalStaffService,
    ConversationPortalCodeService,
    {
      provide: PortalCodeDeliverer,
      inject: [PORTAL_PUBLIC_REDIS],
      useFactory: (redis: Redis) => new PortalCodeDeliverer(redis),
    },
    PortalBookingService,
    PortalClinicalService,
    PortalPackagesService,
    CustomerPushService,
    CustomerMeBillingService,
    CustomerSessionGuard,
    {
      provide: PORTAL_AUTH_START_DISPATCHER,
      inject: [CryptoService, PORTAL_PROOF_KEY, PhoneLookupClient, PORTAL_PUBLIC_REDIS, LOGGER],
      useFactory: (
        crypto: CryptoService,
        key: KeyObject,
        lookup: PhoneLookupClient,
        redis: Redis,
        log: AppLogger,
      ) => new RemoteCodeDispatcher({ crypto, key, lookup, redis, log }),
    },
    {
      provide: PORTAL_PROOF_KEY,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) => customerProofKey(config.auth!.jwtSecret),
    },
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
    {
      provide: PortalAuthLimiter,
      inject: [PORTAL_PUBLIC_REDIS, API_CONFIG],
      useFactory: (redis: Redis, config: ApiConfig) =>
        new PortalAuthLimiter(redis, config.auth!.jwtSecret),
    },
  ],
})
export class PortalModule implements OnApplicationShutdown {
  constructor(@Inject(PORTAL_PUBLIC_REDIS) private readonly redis: Redis) {}
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
