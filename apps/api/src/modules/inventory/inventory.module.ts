import { Module } from '@nestjs/common';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { ImportStorage } from '../../platform/storage/import-storage.js';
import { AuditModule } from '../audit/audit.module.js';
import { BookingModule } from '../booking/booking.module.js';
import { PortalImageFlow } from '../portal/portal-image-flow.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { ConsumptionController } from './consumption.controller.js';
import { ConsumptionService } from './consumption.service.js';
import { ProductImportController } from './import/product-import.controller.js';
import { ProductImportService } from './import/product-import.service.js';
import { InventorySettingsController } from './inventory-settings.controller.js';
import { InventorySettingsService } from './inventory-settings.service.js';
import { MinLevelsController } from './min-levels.controller.js';
import { MinLevelsService } from './min-levels.service.js';
import { NormsController } from './norms.controller.js';
import { NormsService } from './norms.service.js';
import { PendingIssuesController } from './pending-issues.controller.js';
import { PendingIssuesService } from './pending-issues.service.js';
import { ProductsController } from './products.controller.js';
import { ProductsService } from './products.service.js';
import { PurchaseOrdersController } from './purchase-orders.controller.js';
import { PurchaseOrdersService } from './purchase-orders.service.js';
import { PurchaseOrderReceiptsService } from './purchase-order-receipts.service.js';
import { SuppliersController } from './suppliers.controller.js';
import { SuppliersService } from './suppliers.service.js';
import { StockDocumentsController } from './stock-documents.controller.js';
import { StockDocumentsService } from './stock-documents.service.js';
import { StockReadsController } from './stock-reads.controller.js';
import { StockReadsService } from './stock-reads.service.js';
import { WarehousesController } from './warehouses.controller.js';
import { WarehousesService } from './warehouses.service.js';

@Module({
  imports: [AuditModule, RbacModule, BookingModule],
  controllers: [
    ProductImportController,
    ProductsController,
    SuppliersController,
    WarehousesController,
    NormsController,
    StockDocumentsController,
    StockReadsController,
    PurchaseOrdersController,
    ConsumptionController,
    InventorySettingsController,
    MinLevelsController,
    PendingIssuesController,
  ],
  providers: [
    ImportStorage,
    BrandingStorage,
    PortalImageFlow,
    ProductImportService,
    ProductsService,
    SuppliersService,
    WarehousesService,
    NormsService,
    StockDocumentsService,
    StockReadsService,
    PurchaseOrdersService,
    PurchaseOrderReceiptsService,
    ConsumptionService,
    InventorySettingsService,
    MinLevelsService,
    PendingIssuesService,
  ],
})
export class InventoryModule {}
