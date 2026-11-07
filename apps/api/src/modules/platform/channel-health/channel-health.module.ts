// Super Admin channel health wiring (S2-18c; US-ADM-07), imported by createApp only with the platform
// guard (same condition as PlatformTenantsModule): without the platform settings the routes do not
// exist. The service's clock is a factory argument (tests pass their own), as in ChannelModule.
import { Module } from '@nestjs/common';
import { PlatformChannelHealthController } from './channel-health.controller.js';
import { PlatformChannelHealthService } from './channel-health.service.js';

@Module({
  controllers: [PlatformChannelHealthController],
  providers: [
    { provide: PlatformChannelHealthService, useFactory: () => new PlatformChannelHealthService() },
  ],
})
export class PlatformChannelHealthModule {}
