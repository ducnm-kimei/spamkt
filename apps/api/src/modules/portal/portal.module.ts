import { Module } from '@nestjs/common';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { PortalSettingsController } from './portal-settings.controller.js';
import { PortalSettingsService } from './portal-settings.service.js';
import { PortalAssetsController } from './portal-assets.controller.js';
import { PortalAssetsService } from './portal-assets.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [PortalSettingsController, PortalAssetsController],
  providers: [PortalSettingsService, PortalAssetsService, BrandingStorage],
})
export class PortalModule {}
