import { Controller, Get, Header, Inject, Param, Put, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { PortalSettingsService } from './portal-settings.service.js';

// Input schemas contain normalization transforms; document their input JSON shape.
const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;

@ApiTags('portal-settings')
@Controller('portal-settings')
export class PortalSettingsController {
  constructor(@Inject(PortalSettingsService) private readonly svc: PortalSettingsService) {}

  @Get()
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getPortalSettings' })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED.')
  get(@Req() req: Request) {
    const access = scopeAccessOf(req, 'portal.settings');
    return guarded(this.svc.get(actorOf(req), access));
  }

  @Put()
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putPortalSettings' })
  @ApiBody({ schema: schema(shared.portalSettingsBodySchema) })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED; all scope, owner-only fields.')
  @ApiProblemResponse(404, 'NOT_FOUND: sender does not exist in this tenant.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'PORTAL_SENDER_INVALID.')
  put(@Req() req: Request) {
    scopeAccessOf(req, 'portal.settings');
    return guarded(this.svc.put(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Put('branches/:branchId')
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putPortalBranch' })
  @ApiParam({ name: 'branchId', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ schema: schema(shared.portalBranchBodySchema) })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND: missing, archived or out-of-scope branch.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  @ApiProblemResponse(422, 'INVALID_PHONE.')
  putBranch(@Req() req: Request, @Param('branchId') branchId: string) {
    const access = scopeAccessOf(req, 'portal.settings');
    return guarded(
      this.svc.putBranch(actorOf(req), access, branchId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Put('services/:serviceId')
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putPortalService' })
  @ApiParam({ name: 'serviceId', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ schema: schema(shared.portalServiceBodySchema) })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED; all scope required.')
  @ApiProblemResponse(404, 'NOT_FOUND: missing or archived service in this tenant.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  putService(@Req() req: Request, @Param('serviceId') serviceId: string) {
    scopeAccessOf(req, 'portal.settings');
    return guarded(
      this.svc.putService(actorOf(req), serviceId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Put('packages/:packageId')
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putPortalPackage' })
  @ApiParam({ name: 'packageId', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ schema: schema(shared.portalPackageBodySchema) })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED; all scope required.')
  @ApiProblemResponse(404, 'NOT_FOUND: missing or archived package in this tenant.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  putPackage(@Req() req: Request, @Param('packageId') packageId: string) {
    scopeAccessOf(req, 'portal.settings');
    return guarded(
      this.svc.putPackage(actorOf(req), packageId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Put('products/:productId')
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putPortalProduct' })
  @ApiParam({ name: 'productId', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ schema: schema(shared.portalProductBodySchema) })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED; all scope required.')
  @ApiProblemResponse(404, 'NOT_FOUND: missing or archived retail product in this tenant.')
  @ApiProblemResponse(409, 'VERSION_CONFLICT.')
  putProduct(@Req() req: Request, @Param('productId') productId: string) {
    scopeAccessOf(req, 'portal.settings');
    return guarded(
      this.svc.putProduct(actorOf(req), productId, req.body as unknown, auditContextOf(req)),
    );
  }
}
