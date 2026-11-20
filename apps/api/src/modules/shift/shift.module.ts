import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { ShiftTemplateController } from './shift-template.controller.js';
import { ShiftTemplateService } from './shift-template.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [ShiftTemplateController],
  providers: [ShiftTemplateService],
})
export class ShiftModule {}
