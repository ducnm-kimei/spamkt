// S4-05c: booking configuration (service catalogue, per-branch services). Later S4-05 phases add
// resources, branch booking settings, staff skills and the tenant booking settings here.
import { Module } from '@nestjs/common';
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

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [
    ServicesController,
    ResourcesController,
    BranchSettingsController,
    StaffSkillsController,
  ],
  providers: [ServicesService, ResourcesService, BranchSettingsService, StaffSkillsService],
})
export class BookingModule {}
