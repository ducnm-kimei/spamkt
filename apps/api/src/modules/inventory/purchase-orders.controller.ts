import {
  applyDecorators,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { PurchaseOrdersService } from './purchase-orders.service.js';
import { PurchaseOrderReceiptsService } from './purchase-order-receipts.service.js';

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
class PurchaseOrderReceiptLotDto implements shared.PurchaseOrderReceiptLot {
  @ApiProperty({ type: Boolean }) exists!: boolean;
  @ApiProperty({ type: String, format: 'date', nullable: true }) expiryDate!: string | null;
}
@ApiTags('inventory')
@Controller('inventory/purchase-orders')
export class PurchaseOrdersController {
  constructor(
    @Inject(PurchaseOrdersService) private readonly svc: PurchaseOrdersService,
    @Inject(PurchaseOrderReceiptsService) private readonly receipts: PurchaseOrderReceiptsService,
  ) {}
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
  @Get(':id/receipt-lot')
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getPurchaseOrderReceiptLot' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'productId', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'lotCode',
    required: true,
    description: 'Exact, case-sensitive lot code; whitespace is preserved.',
    schema: { type: 'string', minLength: 1, maxLength: 40 },
  })
  @ApiOkResponse({ type: PurchaseOrderReceiptLotDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid query.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered order or product.')
  @ApiProblemResponse(409, 'INVALID_TRANSITION: order is not receivable.')
  @ApiProblemResponse(422, 'WAREHOUSE_ARCHIVED or PRODUCT_ARCHIVED.')
  lookupLot(@Req() req: Request, @Param('id') id: string, @Query() query: unknown) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.receipts.lookupLot(actorOf(req), id, query));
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
  @Post(':id/receipts')
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'receivePurchaseOrder' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[\\x21-\\x7e]{1,100}$' },
  })
  @ApiBody({ required: true, schema: jsonSchema(shared.purchaseOrderReceiptBodySchema) })
  @ApiCreatedResponse({ schema: jsonSchema(shared.purchaseOrderReceiptSchema) })
  @ApiOkResponse({
    schema: jsonSchema(shared.purchaseOrderReceiptSchema),
    description: 'Idempotent replay.',
  })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid key or body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: missing, foreign or uncovered order or line.')
  @ApiProblemResponse(
    409,
    'INVALID_TRANSITION, IDEMPOTENCY_KEY_REUSED, LOT_EXPIRY_MISMATCH or LOT_COST_MISMATCH.',
  )
  @ApiProblemResponse(
    422,
    'RECEIVE_EXCEEDS_ORDERED, QUANTITY_INVALID, PRODUCT_ARCHIVED, WAREHOUSE_ARCHIVED, LOT_CODE_RESERVED or LOT_CODE_TOO_LONG.',
  )
  receive(
    @Req() req: Request,
    @Param('id') id: string,
    @Headers('idempotency-key') key: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(
      this.receipts.receive(actorOf(req), id, req.body as unknown, key, auditContextOf(req)),
    ).then((result) => {
      response.status(result.replayed ? 200 : 201);
      return { document: result.document, order: result.order };
    });
  }
}
