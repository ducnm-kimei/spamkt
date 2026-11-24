import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { CampaignController } from './campaign.controller.js';
import { CampaignService } from './campaign.service.js';
import { SegmentController } from './segment.controller.js';
import { SegmentPreviewService } from './segment-preview.service.js';
import { SegmentService } from './segment.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [CampaignController, SegmentController],
  providers: [CampaignService, SegmentService, SegmentPreviewService],
})
export class CampaignModule {}
