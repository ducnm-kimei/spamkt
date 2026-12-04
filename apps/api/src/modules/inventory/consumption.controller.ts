import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  Inject,
  Param,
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
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import {
  consumptionAvailabilitySchema,
  consumptionDeductionSchema,
  consumptionOptionsSchema,
  stockConsumptionBodySchema,
  stockDocumentSchema,
} from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { ConsumptionService } from './consumption.service.js';

@ApiTags('inventory')
@Controller('inventory/appointments')
export class ConsumptionController {
  constructor(@Inject(ConsumptionService) private readonly service: ConsumptionService) {}

  @Get('availability')
  @RequirePermission('inventory.consume')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getConsumptionAvailability' })
  @ApiOkResponse({
    schema: z.toJSONSchema(consumptionAvailabilitySchema, {
      target: 'openapi-3.0',
    }) as unknown as SchemaObject,
  })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  availability(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.consume');
    return guarded(this.service.availability(actorOf(req)));
  }

  @Get(':appointmentId/deduction')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getAppointmentDeduction' })
  @ApiParam({ name: 'appointmentId', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({
    schema: z.toJSONSchema(consumptionDeductionSchema, {
      target: 'openapi-3.0',
    }) as unknown as SchemaObject,
  })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered appointment.')
  @ApiProblemResponse(409, 'APPOINTMENT_NOT_IN_SERVICE: consume-only access outside service.')
  deduction(@Req() req: Request, @Param('appointmentId') id: string) {
    return guarded(this.service.deduction(actorOf(req), id));
  }

  @Post(':appointmentId/consumption')
  @RequirePermission('inventory.consume')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'postAppointmentConsumption' })
  @ApiParam({ name: 'appointmentId', schema: { type: 'string', format: 'uuid' } })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 100 },
  })
  @ApiBody({
    schema: z.toJSONSchema(stockConsumptionBodySchema, {
      target: 'openapi-3.0',
    }) as unknown as SchemaObject,
  })
  @ApiCreatedResponse({
    schema: z.toJSONSchema(stockDocumentSchema, {
      target: 'openapi-3.0',
    }) as unknown as SchemaObject,
  })
  @ApiOkResponse({
    description: 'Idempotent replay.',
    schema: z.toJSONSchema(stockDocumentSchema, {
      target: 'openapi-3.0',
    }) as unknown as SchemaObject,
  })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid key or body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: appointment, warehouse or product outside scope.')
  @ApiProblemResponse(
    409,
    'APPOINTMENT_NOT_IN_SERVICE, IDEMPOTENCY_KEY_REUSED, INSUFFICIENT_STOCK (lineNo identifies the failing line) or LOT_EXPIRY_MISMATCH.',
  )
  @ApiProblemResponse(422, 'WAREHOUSE_ARCHIVED, PRODUCT_NOT_IN_NORM or QUANTITY_INVALID.')
  post(
    @Req() req: Request,
    @Param('appointmentId') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    scopeAccessOf(req, 'inventory.consume');
    return guarded(this.service.post(actorOf(req), id, body, key, auditContextOf(req))).then(
      (result) => {
        response.status(result.replayed ? 200 : 201);
        return result.document;
      },
    );
  }

  @Get(':appointmentId/consumption-options')
  @RequirePermission('inventory.consume')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getConsumptionOptions' })
  @ApiParam({ name: 'appointmentId', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'includeExtra',
    required: false,
    schema: { type: 'boolean', default: false },
  })
  @ApiQuery({ name: 'q', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 100 } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
  })
  @ApiOkResponse({
    schema: z.toJSONSchema(consumptionOptionsSchema, {
      target: 'openapi-3.0',
    }) as unknown as SchemaObject,
  })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid search query or fields without includeExtra=true.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: malformed, missing, foreign or uncovered appointment.')
  @ApiProblemResponse(409, 'APPOINTMENT_NOT_IN_SERVICE.')
  options(@Req() req: Request, @Param('appointmentId') id: string, @Query() query: unknown) {
    scopeAccessOf(req, 'inventory.consume');
    return guarded(this.service.options(actorOf(req), id, query));
  }
}
