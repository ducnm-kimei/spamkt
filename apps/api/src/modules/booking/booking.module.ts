import { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { AUTH_REDIS_OPTIONS } from '../auth/login-limiter.js';
import { PublicBookingLimiter } from './public/public-booking-limiter.js';
import { PublicBookingWriteService } from './public/public-booking-write.service.js';
import { BookingLinkController } from './booking-link.controller.js';
import { PublicBookingController } from './public/public-booking.controller.js';
import { PublicBookingService } from './public/public-booking.service.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { PortalImageFlow } from '../portal/portal-image-flow.js';
import { BookingLinkService } from './booking-link.service.js';
import { CustomerModule } from '../customer/customer.module.js';
import { AppointmentSpaTransitionService } from './appointment-spa-transition.service.js';
// S4-05: tenant and branch booking configuration.
import { AppointmentTransitionController } from './appointment-transition.controller.js';
import { AppointmentTransitionService } from './appointment-transition.service.js';
import { AppointmentAckController } from './appointment-ack.controller.js';
import { AppointmentAckService } from './appointment-ack.service.js';
import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { AvailabilityService } from './availability.service.js';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { BranchSettingsController } from './branch-settings.controller.js';
import { BranchSettingsService } from './branch-settings.service.js';
import { ResourcesController } from './resources.controller.js';
import { ResourcesService } from './resources.service.js';
import { StaffSkillsController } from './staff-skills.controller.js';
import { StaffSkillsService } from './staff-skills.service.js';
import { PackageImportController } from './service-packages/package-import.controller.js';
import { PackageImportService } from './service-packages/package-import.service.js';
import { ImportStorage } from '../../platform/storage/import-storage.js';
import { ServicePackagesController } from './service-packages/service-packages.controller.js';
import { ServicePackagesService } from './service-packages/service-packages.service.js';
import { VoucherOptionsController, VouchersController } from './vouchers/vouchers.controller.js';
import { VouchersService } from './vouchers/vouchers.service.js';
import { ServicesController } from './services.controller.js';
import { ServicesService } from './services.service.js';
import { TenantBookingController } from './tenant-booking.controller.js';
import { TenantBookingService } from './tenant-booking.service.js';
import { HoldService } from './hold.service.js';
import { AppointmentsController } from './appointments.controller.js';
import { AppointmentWalkInController } from './appointment-walk-in.controller.js';
import { AppointmentWalkInService } from './appointment-walk-in.service.js';
import { AppointmentWriteService } from './appointment-write.service.js';
import { AppointmentsService } from './appointments.service.js';
import { MeTodayController } from './me-today.controller.js';
import { MeTodayService } from './me-today.service.js';
import { CustomerAppointmentsController } from './customer-appointments.controller.js';
import { AppointmentLookupService } from './appointment-lookup.service.js';

const BOOKING_PUBLIC_REDIS = Symbol('BOOKING_PUBLIC_REDIS');

@Module({
  imports: [AuditModule, RbacModule, CustomerModule],
  controllers: [
    PublicBookingController,
    BookingLinkController,
    CustomerAppointmentsController,
    AppointmentWalkInController,
    TenantBookingController,
    ServicesController,
    PackageImportController,
    ServicePackagesController,
    VouchersController,
    VoucherOptionsController,
    ResourcesController,
    BranchSettingsController,
    StaffSkillsController,
    AppointmentsController,
    MeTodayController,
    AppointmentTransitionController,
    AppointmentAckController,
  ],
  exports: [AvailabilityService, HoldService, AppointmentLookupService, AppointmentWalkInService],
  providers: [
    {
      provide: BOOKING_PUBLIC_REDIS,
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
      provide: PublicBookingLimiter,
      inject: [BOOKING_PUBLIC_REDIS, API_CONFIG],
      useFactory: (redis: Redis, config: ApiConfig) =>
        new PublicBookingLimiter(redis, config.auth!.jwtSecret, config.bookingPublicRateLimits!),
    },
    PublicBookingWriteService,
    PublicBookingService,
    BrandingStorage,
    PortalImageFlow,
    BookingLinkService,
    AvailabilityService,
    TenantBookingService,
    ServicesService,
    ServicePackagesService,
    VouchersService,
    PackageImportService,
    ImportStorage,
    ResourcesService,
    BranchSettingsService,
    StaffSkillsService,
    HoldService,
    AppointmentsService,
    MeTodayService,
    AppointmentWriteService,
    AppointmentWalkInService,
    AppointmentTransitionService,
    AppointmentAckService,
    AppointmentSpaTransitionService,
    AppointmentLookupService,
  ],
})
export class BookingModule implements OnApplicationShutdown {
  constructor(@Inject(BOOKING_PUBLIC_REDIS) private readonly redis: Redis) {}
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
