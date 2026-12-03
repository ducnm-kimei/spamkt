import { Controller, Get, Header, Inject, Param, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags, type SchemaObject } from '@nestjs/swagger';
import { consumptionOptionsSchema } from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { ConsumptionService } from './consumption.service.js';

@ApiTags('inventory')
@Controller('inventory/appointments')
export class ConsumptionController {
  constructor(@Inject(ConsumptionService) private readonly service: ConsumptionService) {}

  @Get(':appointmentId/consumption-options')
  @RequirePermission('inventory.consume')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getConsumptionOptions' })
  @ApiParam({ name: 'appointmentId', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({
    schema: z.toJSONSchema(consumptionOptionsSchema, {
      target: 'openapi-3.0',
    }) as unknown as SchemaObject,
  })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered appointment.')
  @ApiProblemResponse(409, 'APPOINTMENT_NOT_IN_SERVICE.')
  options(@Req() req: Request, @Param('appointmentId') id: string) {
    scopeAccessOf(req, 'inventory.consume');
    return guarded(this.service.options(actorOf(req), id));
  }
}
