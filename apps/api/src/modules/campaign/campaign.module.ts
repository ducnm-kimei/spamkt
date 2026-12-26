import { Module } from '@nestjs/common';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { MediaStorage } from '../../platform/storage/media-storage.js';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { CampaignRecipientsService } from './campaign-recipients.service.js';
import { CampaignReportController } from './campaign-report.controller.js';
import { CampaignReportService } from './campaign-report.service.js';
import { CampaignEligibilityService } from './campaign-eligibility.service.js';
import { CAMPAIGN_IMAGE_STORAGE } from './campaign-image.js';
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
    {
      provide: CAMPAIGN_IMAGE_STORAGE,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) =>
        config.storage === undefined ? null : new MediaStorage(config.storage, config.nodeEnv),
    },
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
