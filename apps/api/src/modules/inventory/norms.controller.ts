import { Controller, Get, Header, Inject, Param, Put, Query, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { NormsService } from './norms.service.js';

type NormLine = shared.NormSet['lines'][number];

class InventoryServiceDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ maxLength: 120 }) name!: string;
  @ApiProperty({ enum: ['active', 'archived'] }) status!: 'active' | 'archived';
}
class InventoryServicesDto {
  @ApiProperty({ type: [InventoryServiceDto] }) items!: InventoryServiceDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
}

class NormLineDto implements NormLine {
  @ApiProperty({ format: 'uuid' }) productId!: string;
  @ApiProperty({ minLength: 1, maxLength: 40 }) productCode!: string;
  @ApiProperty({ minLength: 1, maxLength: 200 }) productName!: string;
  @ApiProperty({ minLength: 1, maxLength: 20 }) baseUnit!: string;
  @ApiProperty({ enum: ['active', 'archived'] }) productStatus!: 'active' | 'archived';
  @ApiProperty({
    type: String,
    pattern: '^\\d+(?:\\.\\d{1,3})?$',
    description: 'Positive numeric(14,3), returned as a decimal string.',
  })
  quantity!: string;
}

class NormSetDto implements shared.NormSet {
  @ApiProperty({ format: 'uuid' }) serviceId!: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) version!: number;
  @ApiProperty({ type: [NormLineDto], maxItems: shared.NORM_LINES_MAX }) lines!: NormLineDto[];
}

class NormPutLineBodyDto {
  @ApiProperty({ format: 'uuid' }) productId!: string;
  @ApiProperty({
    type: String,
    pattern: '^\\d+(?:\\.\\d{1,3})?$',
    description: 'Positive numeric(14,3), as a decimal string.',
  })
  quantity!: string;
}

class PutNormSetBodyDto {
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Version last read; zero for first write.',
  })
  expectedVersion!: number;
  @ApiProperty({ type: [NormPutLineBodyDto], maxItems: shared.NORM_LINES_MAX })
  lines!: NormPutLineBodyDto[];
}

const SERVICE_ID = { name: 'serviceId', schema: { type: 'string', format: 'uuid' } } as const;
const DENIED = 'PERMISSION_DENIED or INVENTORY_DISABLED; writes require inventory.manage all.';
const LIMIT = { type: 'integer', minimum: 1, maximum: 50, default: 50 } as const;

@ApiTags('inventory')
@Controller('inventory/services')
export class NormsController {
  constructor(@Inject(NormsService) private readonly svc: NormsService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listInventoryServices' })
  @ApiQuery({ name: 'q', required: false, schema: { type: 'string', maxLength: 120 } })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'limit', required: false, schema: LIMIT })
  @ApiOkResponse({ type: InventoryServicesDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid query.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.list(actorOf(req), query));
  }

  @Get(':serviceId/norms')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getServiceNorms' })
  @ApiParam(SERVICE_ID)
  @ApiOkResponse({ type: NormSetDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign service.')
  get(@Req() req: Request, @Param('serviceId') serviceId: string) {
    return guarded(this.svc.get(actorOf(req), serviceId));
  }

  @Put(':serviceId/norms')
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putServiceNorms', summary: 'Replace the service norm set.' })
  @ApiParam(SERVICE_ID)
  @ApiBody({ type: PutNormSetBodyDto })
  @ApiOkResponse({ type: NormSetDto })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body or quantity.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing or foreign service.')
  @ApiProblemResponse(409, `${shared.INVENTORY_ERROR_CODES.VERSION_CONFLICT}: stale version.`)
  @ApiProblemResponse(
    422,
    `${shared.INVENTORY_ERROR_CODES.NORM_INVALID}, ${shared.INVENTORY_ERROR_CODES.NORM_DUPLICATE_PRODUCT}, ${shared.INVENTORY_ERROR_CODES.NORM_TOO_MANY_LINES}, or ${shared.INVENTORY_ERROR_CODES.PRODUCT_ARCHIVED}.`,
  )
  put(@Req() req: Request, @Param('serviceId') serviceId: string) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.put(actorOf(req), serviceId, req.body as unknown, auditContextOf(req)));
  }
}
