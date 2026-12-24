import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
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
  ApiTags,
} from '@nestjs/swagger';
import {
  MAX_UNIT_PRICE_VND,
  STOCK_DOCUMENT_KINDS,
  STOCK_MOVEMENT_KINDS,
  type StockDocument,
  type StockMovement,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { StockDocumentsService } from './stock-documents.service.js';

class StockDocumentLineBodyDto {
  @ApiProperty({ format: 'uuid' }) productId!: string;
  @ApiProperty({ required: false, description: 'Receipt, disposal and transfer lines.' })
  enteredUnit?: string;
  @ApiProperty({ required: false, description: 'Receipt, disposal and transfer lines.' })
  enteredQuantity?: string;
  @ApiProperty({ required: false, description: 'Required for stocktake lines.' })
  countedQuantity?: string;
  @ApiProperty({ required: false }) lotCode?: string;
  @ApiProperty({ required: false, format: 'date' }) expiryDate?: string;
  @ApiProperty({
    required: false,
    type: 'integer',
    minimum: 0,
    maximum: MAX_UNIT_PRICE_VND,
    nullable: true,
    description: 'Receipt lines only: integer VND per base unit; requires inventory.cost_view.',
  })
  unitCostVnd?: number | null;
}
class StockDocumentBodyDto {
  @ApiProperty({ enum: ['receipt', 'disposal', 'stocktake', 'transfer'] })
  kind!: 'receipt' | 'disposal' | 'stocktake' | 'transfer';
  @ApiProperty({ format: 'uuid' }) warehouseId!: string;
  @ApiProperty({ required: false, format: 'uuid', description: 'Required for transfer.' })
  destWarehouseId?: string;
  @ApiProperty({ required: false }) reasonCode?: string;
  @ApiProperty({ required: false }) note?: string;
  @ApiProperty({
    type: [StockDocumentLineBodyDto],
    minItems: 1,
    maxItems: 200,
    description: 'Transfer documents are limited to 100 input lines.',
  })
  lines!: StockDocumentLineBodyDto[];
}
class StockReversalBodyDto {
  @ApiProperty({ required: false, minLength: 1, maxLength: 40 }) reasonCode?: string;
  @ApiProperty({ required: false, maxLength: 500 }) note?: string;
}
class StockMovementDto implements StockMovement {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: 'integer' }) lineNo!: number;
  @ApiProperty({ enum: STOCK_MOVEMENT_KINDS }) kind!: StockMovement['kind'];
  @ApiProperty({ format: 'uuid' }) warehouseId!: string;
  @ApiProperty({ format: 'uuid' }) productId!: string;
  @ApiProperty() quantity!: string;
  @ApiProperty({ type: String, nullable: true }) countedQuantity!: string | null;
  @ApiProperty({ type: String, nullable: true }) lotCode!: string | null;
  @ApiProperty({ type: String, nullable: true, format: 'date' }) expiryDate!: string | null;
  @ApiProperty() enteredUnit!: string;
  @ApiProperty() enteredQuantity!: string;
  @ApiProperty() unitFactor!: string;
  @ApiProperty({ type: String, nullable: true, format: 'uuid' }) reversesMovementId!: string | null;
  @ApiProperty({ required: false, type: String, nullable: true }) supplierLotCode?: string | null;
  @ApiProperty({
    required: false,
    type: 'integer',
    nullable: true,
    minimum: 0,
    maximum: MAX_UNIT_PRICE_VND,
  })
  unitCostVnd?: number | null;
}
class StockDocumentDto implements StockDocument {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() code!: string;
  @ApiProperty({ enum: STOCK_DOCUMENT_KINDS }) kind!: StockDocument['kind'];
  @ApiProperty({ enum: ['manual', 'auto_deduct', 'auto_retry', 'purchase_receipt'] })
  source!: StockDocument['source'];
  @ApiProperty({ format: 'uuid' }) warehouseId!: string;
  @ApiProperty({ type: String, nullable: true, format: 'uuid' }) destWarehouseId!: string | null;
  @ApiProperty({ type: String, nullable: true, format: 'uuid' }) appointmentId!: string | null;
  @ApiProperty({ type: String, nullable: true, format: 'uuid' }) reversesDocumentId!: string | null;
  @ApiProperty({ type: String, nullable: true }) reasonCode!: string | null;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  @ApiProperty({ type: String, nullable: true, format: 'uuid' }) createdBy!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: [StockMovementDto] }) lines!: StockMovementDto[];
}

@ApiTags('inventory')
@Controller('inventory/documents')
export class StockDocumentsController {
  constructor(@Inject(StockDocumentsService) private readonly service: StockDocumentsService) {}
  @Post()
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'postStockDocument' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 100 },
  })
  @ApiBody({ type: StockDocumentBodyDto })
  @ApiCreatedResponse({ type: StockDocumentDto })
  @ApiOkResponse({ type: StockDocumentDto, description: 'Idempotent replay.' })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid kind, key or body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'Warehouse, product or tenant scope not found.')
  @ApiProblemResponse(
    409,
    'IDEMPOTENCY_KEY_REUSED, INSUFFICIENT_STOCK (lineNo identifies the failing line), LOT_EXPIRY_MISMATCH or LOT_COST_MISMATCH.',
  )
  @ApiProblemResponse(
    422,
    'WAREHOUSE_ARCHIVED, PRODUCT_ARCHIVED, QUANTITY_INVALID, TRANSFER_SAME_WAREHOUSE, LOT_CODE_RESERVED or LOT_CODE_TOO_LONG.',
  )
  post(
    @Req() req: Request,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.service.post(actorOf(req), body, key, auditContextOf(req))).then(
      (result) => {
        response.status(result.replayed ? 200 : 201);
        return result.document;
      },
    );
  }

  @Post(':id/reversal')
  @HttpCode(201)
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'reverseStockDocument' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ type: StockReversalBodyDto })
  @ApiCreatedResponse({ type: StockDocumentDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid reversal body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered document.')
  @ApiProblemResponse(
    409,
    'ALREADY_REVERSED, INSUFFICIENT_STOCK, LOT_EXPIRY_MISMATCH, LOT_COST_MISMATCH or REVERSAL_NOT_ALLOWED.',
  )
  @ApiProblemResponse(422, 'WAREHOUSE_ARCHIVED or PRODUCT_ARCHIVED.')
  reverse(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.service.reverse(actorOf(req), id, body, auditContextOf(req)));
  }
}
