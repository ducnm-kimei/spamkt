import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { PortalSettingsController } from './portal-settings.controller.js';
import { PortalSettingsService } from './portal-settings.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [PortalSettingsController],
  providers: [PortalSettingsService],
})
export class PortalModule {}
