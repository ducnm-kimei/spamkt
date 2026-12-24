// Tenant profile, settings and logo API (S1-12a, b, f).
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { BrandIconService } from './brand-icon.service.js';
import { BrandingService } from './branding.service.js';
import { TenantController } from './tenant.controller.js';
import { TenantService } from './tenant.service.js';

@Module({
  imports: [AuditModule, AuthModule],
  controllers: [TenantController],
  providers: [TenantService, BrandingService, BrandIconService, BrandingStorage],
})
export class TenantProfileModule {}
