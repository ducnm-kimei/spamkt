import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { ShiftTemplateController } from './shift-template.controller.js';
import { ShiftTemplateService } from './shift-template.service.js';
import { ShiftController } from './shift.controller.js';
import { ShiftService } from './shift.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [ShiftTemplateController, ShiftController],
  providers: [ShiftTemplateService, ShiftService],
})
export class ShiftModule {}
