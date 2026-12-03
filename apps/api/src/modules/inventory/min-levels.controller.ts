import { Controller, Get, Header, Inject, Put, Query, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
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
import { MinLevelsService } from './min-levels.service.js';

const schemaOf = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: 'openapi-3.0' }) as SchemaObject;
const response = (schema: z.ZodType) => ApiOkResponse({ schema: schemaOf(schema) });

@ApiTags('inventory')
@Controller('inventory/min-levels')
@ApiProblemResponse(401, 'Unauthenticated.')
@ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
export class MinLevelsController {
  constructor(@Inject(MinLevelsService) private readonly svc: MinLevelsService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listMinLevels' })
  @ApiQuery({ name: 'warehouseId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
  })
  @response(shared.minLevelPageSchema)
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid warehouse, limit or tuple cursor.')
  @ApiProblemResponse(404, 'NOT_FOUND: warehouse is missing, foreign or uncovered.')
  list(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.svc.list(actorOf(req), query));
  }

  @Put()
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putMinLevels' })
  @ApiBody({ schema: schemaOf(shared.minLevelsPutBodySchema) })
  @response(shared.minLevelsPutResultSchema)
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body or duplicate product ids.')
  @ApiProblemResponse(404, 'NOT_FOUND: warehouse or product is missing, foreign or uncovered.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'WAREHOUSE_ARCHIVED or PRODUCT_ARCHIVED.')
  put(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.put(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
}
