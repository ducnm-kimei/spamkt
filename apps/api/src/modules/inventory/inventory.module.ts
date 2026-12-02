import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { NormsController } from './norms.controller.js';
import { NormsService } from './norms.service.js';
import { ProductsController } from './products.controller.js';
import { ProductsService } from './products.service.js';
import { SuppliersController } from './suppliers.controller.js';
import { SuppliersService } from './suppliers.service.js';
import { WarehousesController } from './warehouses.controller.js';
import { WarehousesService } from './warehouses.service.js';

@Module({
  imports: [AuditModule, RbacModule],
  controllers: [ProductsController, SuppliersController, WarehousesController, NormsController],
  providers: [ProductsService, SuppliersService, WarehousesService, NormsService],
})
export class InventoryModule {}
