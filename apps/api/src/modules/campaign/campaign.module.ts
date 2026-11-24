import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { SegmentController } from './segment.controller.js';
import { SegmentService } from './segment.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [SegmentController],
  providers: [SegmentService],
})
export class CampaignModule {}
