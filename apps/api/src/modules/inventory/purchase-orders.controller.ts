import {
  applyDecorators,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Query,
  Req,
} from '@nestjs/common';
import {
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
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { PurchaseOrdersService } from './purchase-orders.service.js';

const response = (schema: z.ZodType) =>
  ApiOkResponse({ schema: z.toJSONSchema(schema, { target: 'openapi-3.0' }) as SchemaObject });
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
}
