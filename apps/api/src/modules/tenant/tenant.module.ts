// Tenant profile API (S1-12a). Read-only for now; settings, branding and branches follow in S1-12b-f.
import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { TenantController } from './tenant.controller.js';
import { TenantService } from './tenant.service.js';

@Module({
  imports: [AuditModule, AuthModule],
  controllers: [TenantController],
  providers: [TenantService],
})
export class TenantProfileModule {}
