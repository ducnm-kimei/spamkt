// S36-02c: in-app calls, staff and customer routes (API_CONFIG is global).
import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module.js';
import { CallMedia } from './call-media.js';
import { CallController } from './call.controller.js';
import { CallService } from './call.service.js';
import { PortalCallController } from './portal-call.controller.js';

@Module({
  imports: [RbacModule],
  controllers: [CallController, PortalCallController],
  providers: [CallService, CallMedia],
})
export class CallModule {}
