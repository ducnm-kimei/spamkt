import { PublicBookingWriteService } from './public/public-booking-write.service.js';
import { BookingLinkController } from './booking-link.controller.js';
import { PublicBookingController } from './public/public-booking.controller.js';
import { PublicBookingService } from './public/public-booking.service.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { BookingLinkService } from './booking-link.service.js';
import { CustomerModule } from '../customer/customer.module.js';
import { AppointmentSpaTransitionService } from './appointment-spa-transition.service.js';
// S4-05: tenant and branch booking configuration.
import { AppointmentTransitionController } from './appointment-transition.controller.js';
import { AppointmentTransitionService } from './appointment-transition.service.js';
import { Module } from '@nestjs/common';
import { AvailabilityService } from './availability.service.js';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { BranchSettingsController } from './branch-settings.controller.js';
import { BranchSettingsService } from './branch-settings.service.js';
import { ResourcesController } from './resources.controller.js';
import { ResourcesService } from './resources.service.js';
import { StaffSkillsController } from './staff-skills.controller.js';
import { StaffSkillsService } from './staff-skills.service.js';
import { ServicesController } from './services.controller.js';
import { ServicesService } from './services.service.js';
import { TenantBookingController } from './tenant-booking.controller.js';
import { TenantBookingService } from './tenant-booking.service.js';
import { HoldService } from './hold.service.js';
import { AppointmentsController } from './appointments.controller.js';
import { AppointmentWriteService } from './appointment-write.service.js';
import { AppointmentsService } from './appointments.service.js';
import { CustomerAppointmentsController } from './customer-appointments.controller.js';

@Module({
  imports: [AuditModule, RbacModule, CustomerModule],
  controllers: [
    PublicBookingController,
    BookingLinkController,
    CustomerAppointmentsController,
    TenantBookingController,
    ServicesController,
    ResourcesController,
    BranchSettingsController,
    StaffSkillsController,
    AppointmentsController,
    AppointmentTransitionController,
  ],
  exports: [AvailabilityService, HoldService],
  providers: [
    PublicBookingWriteService,
    PublicBookingService,
    BrandingStorage,
    BookingLinkService,
    AvailabilityService,
    TenantBookingService,
    ServicesService,
    ResourcesService,
    BranchSettingsService,
    StaffSkillsService,
    HoldService,
    AppointmentsService,
    AppointmentWriteService,
    AppointmentTransitionService,
    AppointmentSpaTransitionService,
  ],
})
export class BookingModule {}
