import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { CampaignRecipientsService } from './campaign-recipients.service.js';
import { CampaignReportController } from './campaign-report.controller.js';
import { CampaignReportService } from './campaign-report.service.js';
import { CampaignEligibilityService } from './campaign-eligibility.service.js';
import { CampaignSettingsController } from './campaign-settings.controller.js';
import { CampaignSettingsService } from './campaign-settings.service.js';
import { CampaignController } from './campaign.controller.js';
import { CampaignTransitionService } from './campaign-transition.service.js';
import { CampaignService } from './campaign.service.js';
import { SegmentController } from './segment.controller.js';
import { SegmentPreviewService } from './segment-preview.service.js';
import { SegmentService } from './segment.service.js';
import { SegmentUploadController } from './segment-upload.controller.js';
import { SegmentUploadService } from './segment-upload.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [
    CampaignController,
    CampaignSettingsController,
    SegmentController,
    SegmentUploadController,
    CampaignReportController,
  ],
  providers: [
    CampaignService,
    CampaignTransitionService,
    CampaignRecipientsService,
    CampaignReportService,
    CampaignEligibilityService,
    CampaignSettingsService,
    SegmentService,
    SegmentPreviewService,
    SegmentUploadService,
  ],
})
export class CampaignModule {}
