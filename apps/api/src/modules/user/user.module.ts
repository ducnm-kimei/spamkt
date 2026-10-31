// Staff management API (S1-13): scoped list and detail (S1-13c), creation (S1-13f), profile edit (S1-13g).
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { StaffCreateController } from './staff-create.controller.js';
import { StaffCreateService } from './staff-create.service.js';
import { StaffProfileController } from './staff-profile.controller.js';
import { StaffProfileService } from './staff-profile.service.js';
import { StaffReadController } from './staff-read.controller.js';

@Module({
  imports: [RbacModule, AuditModule],
  controllers: [StaffReadController, StaffCreateController, StaffProfileController],
  providers: [StaffCreateService, StaffProfileService],
})
export class UserModule {}
