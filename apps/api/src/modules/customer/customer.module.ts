import { Module } from '@nestjs/common';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { CryptoModule } from '../../platform/crypto/crypto.module.js';
import { ClinicalStorage } from '../../platform/storage/clinical-storage.js';
import { ImportStorage } from '../../platform/storage/import-storage.js';
import { ExportStorage } from '../../platform/storage/export-storage.js';
import { MediaStorage } from '../../platform/storage/media-storage.js';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { ClinicalController } from './clinical/clinical.controller.js';
import { ClinicalPhotosService } from './clinical/clinical-photos.service.js';
import { ClinicalService } from './clinical/clinical.service.js';
import { ConsentsService } from './clinical/consents.service.js';
import { BranchOrderService } from './billing/branch-order.service.js';
import { BranchOrdersController } from './billing/branch-orders.controller.js';
import { CustomerBalanceAdjustmentController } from './billing/customer-balance-adjustment.controller.js';
import { CustomerBalanceAdjustmentService } from './billing/customer-balance-adjustment.service.js';
import { CustomerBalanceLedgerService } from './billing/customer-balance-ledger.service.js';
import { CustomerBillingController } from './billing/customer-billing.controller.js';
import { CustomerOrderReturnService } from './billing/customer-order-return.service.js';
import { CustomerOrderService } from './billing/customer-order.service.js';
import { CustomerPackageSaleService } from './billing/customer-package-sale.service.js';
import { CustomerPaymentService } from './billing/customer-payment.service.js';
import {
  CustomerPackageController,
  CustomerPackageTemplatesController,
} from './packages/customer-package.controller.js';
import { CustomerPackageConversionService } from './packages/customer-package-conversion.service.js';
import { CustomerPackageService } from './packages/customer-package.service.js';
import { CustomerController } from './customer.controller.js';
import { CUSTOMER_MEDIA_STORAGE, CustomerService } from './customer.service.js';
import { CustomerIdentityService } from './customer-identity.service.js';
import { CustomerMergeService } from './customer-merge.service.js';
import { CustomerWriteService } from './customer-write.service.js';
import { OptOutService } from './opt-out.service.js';
import { DefinitionsController } from './definitions.controller.js';
import { DefinitionsService } from './definitions.service.js';
import { ImportController } from './import/import.controller.js';
import { ImportService } from './import/import.service.js';
import { MatchImportController } from './import/match-import.controller.js';
import { MatchImportService } from './import/match-import.service.js';
import { TIMELINE_SOURCES } from './timeline/sources.js';
import { TIMELINE_SOURCES_TOKEN } from './timeline/timeline-source.js';
import { CustomerTimelineService } from './timeline/timeline.service.js';

@Module({
  imports: [AuditModule, RbacModule, CryptoModule],
  exports: [ClinicalService, CustomerBalanceLedgerService], // S32-02d: S32-04/05/07 and S33 grant through it
  // S7-14c: ImportController first, so `customers/:id` never shadows `customers/imports`.
  controllers: [
    ImportController,
    MatchImportController,
    CustomerController,
    CustomerBillingController,
    CustomerBalanceAdjustmentController, // S33-04a
    BranchOrdersController, // S25-05a: GET /orders
    CustomerPackageController, // S13-01b
    CustomerPackageTemplatesController, // S25-07
    DefinitionsController,
    ClinicalController,
  ],
  // CustomerWriteService (S3-10d) injects AuditWriter and CryptoService.
  providers: [
    CustomerService,
    {
      // S26-02c: signs the cached avatar of GET list/detail; null without configured storage.
      provide: CUSTOMER_MEDIA_STORAGE,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) =>
        config.storage === undefined ? null : new MediaStorage(config.storage, config.nodeEnv),
    },
    CustomerWriteService,
    CustomerIdentityService,
    CustomerMergeService,
    OptOutService,
    CustomerOrderService, // S19-03b: customer order routes, injects AuditWriter
    CustomerOrderReturnService, // S33-03c: partial order return, injects AuditWriter
    BranchOrderService, // S25-05a: recent branch orders (read only)
    CustomerPaymentService, // S19-04b: customer payment routes, injects AuditWriter
    CustomerBalanceLedgerService, // S32-02d: audited grant create/close, injects AuditWriter
    CustomerBalanceAdjustmentService, // S33-04a: adjustments with a reason, through the ledger service
    CustomerPackageService, // S13-01b: package routes, injects AuditWriter
    CustomerPackageConversionService, // S33-01b: sessions to balance and undo, injects AuditWriter
    CustomerPackageSaleService, // S20-03b: atomic package sale
    DefinitionsService,
    ConsentsService, // S3-12d: consents (clinical/), injects AuditWriter
    ClinicalService, // S3-12e: audited clinical reads, injects AuditWriter and CryptoService
    ClinicalPhotosService, // S3-12h: photo routes, injects AuditWriter and ClinicalStorage
    ClinicalStorage,
    CustomerTimelineService, // S3-13a: the timeline core and its source registry
    { provide: TIMELINE_SOURCES_TOKEN, useValue: TIMELINE_SOURCES },
    MatchImportService,
    ImportService, // S7-14c: upload and preview, injects CryptoService and ImportStorage
    ImportStorage,
    ExportStorage,
  ],
})
export class CustomerModule {}
