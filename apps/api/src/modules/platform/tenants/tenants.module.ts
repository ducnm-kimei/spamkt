// Super Admin tenant management wiring (S1-16l), imported by createApp only with the platform guard
// (same condition as PlatformAuthModule): without the platform settings these routes do not exist.
import { Module } from '@nestjs/common';
import { API_CONFIG, type ApiConfig } from '../../../platform/config/config.module.js';
import { ConfigKeyProvider, KeyProvider } from '../../../platform/crypto/key-provider.js';
import { ProvisionTenantService } from './provision-tenant.service.js';
import { PlatformPlansController, PlatformTenantsController } from './tenants.controller.js';
import { PlatformTenantsService } from './tenants.service.js';

@Module({
  controllers: [PlatformTenantsController, PlatformPlansController],
  providers: [
    {
      provide: KeyProvider,
      inject: [API_CONFIG],
      useFactory: (c: ApiConfig) => new ConfigKeyProvider(c),
    },
    ProvisionTenantService,
    PlatformTenantsService,
  ],
})
export class PlatformTenantsModule {}
