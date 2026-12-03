import {
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
  PickType,
  type SchemaObject,
} from '@nestjs/swagger';
import { type Warehouse, warehouseUpdateSchema } from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { WarehousesService } from './warehouses.service.js';

class CreateWarehouseBodyDto {
  @ApiProperty({ minLength: 1, maxLength: 100 }) name!: string;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Required; null means the central warehouse.',
  })
  branchId!: string | null;
}
class UpdateWarehouseBodyDto extends PickType(CreateWarehouseBodyDto, ['name'] as const) {
  @ApiProperty({ type: 'integer', minimum: 1 }) expectedVersion!: number;
}
class WarehouseDto extends CreateWarehouseBodyDto implements Warehouse {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() isDefault!: boolean;
  @ApiProperty({ enum: ['active', 'archived'] }) status!: Warehouse['status'];
  @ApiProperty({ type: String, nullable: true, format: 'date-time' }) archivedAt!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
class WarehousePageDto {
  @ApiProperty({ type: [WarehouseDto] }) items!: WarehouseDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
const ID = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const DENIED = 'PERMISSION_DENIED or INVENTORY_DISABLED.';
@ApiTags('inventory')
@Controller('inventory/warehouses')
export class WarehousesController {
  constructor(@Inject(WarehousesService) private readonly svc: WarehousesService) {}
  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listWarehouses' })
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: ['active', 'archived', 'all'], default: 'active' },
  })
  @ApiQuery({ name: 'branchId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
  })
  @ApiOkResponse({ type: WarehousePageDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid filters, limit or cursor.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.list(actorOf(req), query));
  }
  @Post()
  @HttpCode(201)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createWarehouse' })
  @ApiBody({ type: CreateWarehouseBodyDto })
  @ApiCreatedResponse({ type: WarehouseDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: missing, foreign or uncovered branch; central requires all.')
  @ApiProblemResponse(409, 'WAREHOUSE_NAME_TAKEN.')
  @ApiProblemResponse(422, 'BRANCH_ARCHIVED.')
  create(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
  @Patch(':id')
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateWarehouse' })
  @ApiParam(ID)
  @ApiBody({ type: UpdateWarehouseBodyDto })
  @ApiOkResponse({ type: WarehouseDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: only name and expectedVersion are accepted.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered warehouse.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT or WAREHOUSE_NAME_TAKEN.')
  update(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.update(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
  @Post(':id/default')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'setDefaultWarehouse' })
  @ApiParam(ID)
  @ApiBody({
    schema: z.toJSONSchema(warehouseUpdateSchema.pick({ expectedVersion: true }), {
      target: 'openapi-3.0',
    }) as SchemaObject,
  })
  @ApiOkResponse({ type: WarehouseDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body or central warehouse.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered warehouse.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'WAREHOUSE_ARCHIVED or BRANCH_ARCHIVED.')
  setDefault(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.setDefault(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'archiveWarehouse' })
  @ApiParam(ID)
  @ApiOkResponse({ type: WarehouseDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered warehouse.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT or WAREHOUSE_NOT_EMPTY.')
  archive(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.setArchived(actorOf(req), id, true, auditContextOf(req)));
  }
  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'restoreWarehouse' })
  @ApiParam(ID)
  @ApiOkResponse({ type: WarehouseDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered warehouse.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'BRANCH_ARCHIVED.')
  restore(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.setArchived(actorOf(req), id, false, auditContextOf(req)));
  }
}
