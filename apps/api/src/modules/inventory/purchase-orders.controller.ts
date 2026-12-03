import {
  applyDecorators,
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
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { PurchaseOrdersService } from './purchase-orders.service.js';

const jsonSchema = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: 'openapi-3.0' }) as SchemaObject;
const response = (schema: z.ZodType) => ApiOkResponse({ schema: jsonSchema(schema) });
const read = () =>
  applyDecorators(
    Authenticated(),
    Header('Cache-Control', 'no-store'),
    ApiProblemResponse(400, 'BAD_REQUEST: invalid filters, limit or cursor.'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.'),
    ApiProblemResponse(
      404,
      'NOT_FOUND: malformed, missing, foreign or uncovered order or warehouse.',
    ),
  );
const write = () =>
  applyDecorators(
    RequirePermission('inventory.manage'),
    Header('Cache-Control', 'no-store'),
    ApiProblemResponse(400, 'BAD_REQUEST: invalid body.'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.'),
    ApiProblemResponse(404, 'NOT_FOUND: missing, foreign or uncovered order or reference.'),
    ApiProblemResponse(409, 'VERSION_CONFLICT or PURCHASE_ORDER_NOT_EDITABLE.'),
    ApiProblemResponse(
      422,
      'WAREHOUSE_ARCHIVED, SUPPLIER_ARCHIVED, PRODUCT_ARCHIVED or QUANTITY_INVALID.',
    ),
  );
@ApiTags('inventory')
@Controller('inventory/purchase-orders')
export class PurchaseOrdersController {
  constructor(@Inject(PurchaseOrdersService) private readonly svc: PurchaseOrdersService) {}
  @Get()
  @read()
  @ApiOperation({ operationId: 'listPurchaseOrders' })
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: [...shared.PURCHASE_ORDER_STATUSES] },
  })
  @ApiQuery({ name: 'supplierId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'warehouseId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
  })
  @response(shared.purchaseOrderPageSchema)
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.list(actorOf(req), query));
  }
  @Get(':id')
  @read()
  @ApiOperation({ operationId: 'getPurchaseOrder' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @response(shared.purchaseOrderSchema)
  get(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.svc.get(actorOf(req), id));
  }
  @Post()
  @HttpCode(201)
  @write()
  @ApiOperation({ operationId: 'createPurchaseOrder' })
  @ApiBody({ required: true, schema: jsonSchema(shared.purchaseOrderCreateSchema) })
  @ApiCreatedResponse({ schema: jsonSchema(shared.purchaseOrderSchema) })
  create(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
  @Patch(':id')
  @write()
  @ApiOperation({ operationId: 'updatePurchaseOrder' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ required: true, schema: jsonSchema(shared.purchaseOrderUpdateSchema) })
  @response(shared.purchaseOrderSchema)
  update(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.update(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'approvePurchaseOrder' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ required: true, schema: jsonSchema(shared.purchaseOrderApproveSchema) })
  @response(shared.purchaseOrderSchema)
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED, INVENTORY_DISABLED or SECOND_APPROVER_REQUIRED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered order.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT or INVALID_TRANSITION.')
  approve(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.approve(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'cancelPurchaseOrder' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ required: true, schema: jsonSchema(shared.purchaseOrderReasonSchema) })
  @response(shared.purchaseOrderSchema)
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered order.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT or INVALID_TRANSITION.')
  cancel(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.cancel(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
  @Post(':id/close')
  @HttpCode(200)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'closePurchaseOrder' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ required: true, schema: jsonSchema(shared.purchaseOrderReasonSchema) })
  @response(shared.purchaseOrderSchema)
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered order.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT or INVALID_TRANSITION.')
  close(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.close(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
}
