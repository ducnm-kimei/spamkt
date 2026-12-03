import { Controller, Get, Header, Inject, Put, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiTags, type SchemaObject } from '@nestjs/swagger';
import { inventorySettingsBodySchema, inventorySettingsSchema } from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { InventorySettingsService } from './inventory-settings.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as SchemaObject;
@ApiTags('inventory')
@Controller('inventory/settings')
export class InventorySettingsController {
  constructor(@Inject(InventorySettingsService) private readonly svc: InventorySettingsService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getInventorySettings' })
  @ApiOkResponse({ schema: schema(inventorySettingsSchema) })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  get(@Req() req: Request) {
    return guarded(this.svc.get(actorOf(req)));
  }

  @Put()
  @RequirePermission('inventory.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putInventorySettings' })
  @ApiBody({ schema: schema(inventorySettingsBodySchema) })
  @ApiOkResponse({ schema: schema(inventorySettingsSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED; manage all required.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'EXPIRY_DAYS_INVALID: expected 7 to 180.')
  put(@Req() req: Request) {
    scopeAccessOf(req, 'inventory.manage');
    return guarded(this.svc.put(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
}
