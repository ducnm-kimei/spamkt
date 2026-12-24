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
import { StockReadsService } from './stock-reads.service.js';

// Generate OpenAPI 3.0 response shapes from the same schemas used to serialize reads.
const response = (schema: z.ZodType) =>
  ApiOkResponse({ schema: z.toJSONSchema(schema, { target: 'openapi-3.0' }) as SchemaObject });
const read = () =>
  applyDecorators(
    Authenticated(),
    Header('Cache-Control', 'no-store'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.'),
    ApiProblemResponse(404, 'NOT_FOUND: missing, foreign or uncovered warehouse or document.'),
  );
const page = () =>
  applyDecorators(
    ApiQuery({ name: 'warehouseId', required: false, schema: { type: 'string', format: 'uuid' } }),
    ApiQuery({ name: 'cursor', required: false, type: String }),
    ApiQuery({
      name: 'limit',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
    }),
    ApiProblemResponse(400, 'BAD_REQUEST: invalid filters, limit or cursor.'),
  );
const product = () =>
  ApiQuery({ name: 'productId', required: false, schema: { type: 'string', format: 'uuid' } });
const dated = (kinds: readonly string[]) =>
  applyDecorators(
    ApiQuery({ name: 'kind', required: false, schema: { type: 'string', enum: [...kinds] } }),
    ApiQuery({
      name: 'from',
      required: false,
      schema: { type: 'string', format: 'date-time' },
      description: 'Inclusive; ISO datetime with offset.',
    }),
    ApiQuery({
      name: 'to',
      required: false,
      schema: { type: 'string', format: 'date-time' },
      description: 'Exclusive; ISO datetime with offset.',
    }),
  );
@ApiTags('inventory')
@Controller('inventory')
export class StockReadsController {
  constructor(@Inject(StockReadsService) private readonly svc: StockReadsService) {}
  @Get('alerts')
  @read()
  @page()
  @ApiQuery({
    name: 'kind',
    required: false,
    schema: { type: 'string', enum: [...shared.ALERT_LIST_KINDS], default: 'low_stock' },
  })
  @ApiOperation({ operationId: 'listInventoryAlerts' })
  @response(shared.alertPageSchema)
  alerts(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.alerts(actorOf(req), query));
  }
  @Get('balances')
  @read()
  @page()
  @product()
  @ApiQuery({
    name: 'lotCode',
    required: false,
    schema: { type: 'string', maxLength: 40 },
    description: 'Empty string selects balances without a lot.',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    schema: { type: 'string', maxLength: 80 },
    description: 'Case-insensitive substring of product code or name.',
  })
  @ApiOperation({ operationId: 'listStockBalances' })
  @response(shared.stockBalancePageSchema)
  balances(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.balances(actorOf(req), query));
  }
  @Get('movements')
  @read()
  @page()
  @product()
  @dated(shared.STOCK_MOVEMENT_KINDS)
  @ApiOperation({ operationId: 'listStockMovements' })
  @response(shared.stockMovementPageSchema)
  movements(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.movements(actorOf(req), query));
  }
  @Get('documents')
  @read()
  @page()
  @dated(shared.STOCK_DOCUMENT_KINDS)
  @ApiOperation({ operationId: 'listStockDocuments' })
  @response(shared.stockDocumentPageSchema)
  documents(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.documents(actorOf(req), query));
  }
  @Get('documents/:id')
  @read()
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOperation({ operationId: 'getStockDocument' })
  @response(shared.stockDocumentSchema)
  document(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.svc.document(actorOf(req), id));
  }
}
