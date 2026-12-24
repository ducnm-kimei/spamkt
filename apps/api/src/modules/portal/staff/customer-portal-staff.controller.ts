import { Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { CustomerPortalStaffService } from './customer-portal-staff.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const uuidParam = { name: 'id', schema: { type: 'string', format: 'uuid' } };

@ApiTags('customer-portal-staff')
@Controller('customers/:id/portal')
export class CustomerPortalStaffController {
  constructor(
    @Inject(CustomerPortalStaffService) private readonly service: CustomerPortalStaffService,
  ) {}

  @Get()
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getCustomerPortal' })
  @ApiParam(uuidParam)
  @ApiOkResponse({ schema: schema(shared.portalStaffStatusSchema) })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND.')
  status(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.service.status(actorOf(req), id));
  }

  @Post('code')
  @HttpCode(201)
  @RequirePermission('customer.portal_invite')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'issueCustomerPortalCode' })
  @ApiParam(uuidParam)
  @ApiBody({ schema: schema(shared.portalStaffCodeBodySchema) })
  @ApiCreatedResponse({ schema: schema(shared.portalStaffCodeSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND or PORTAL_UNAVAILABLE.')
  @ApiProblemResponse(
    409,
    'PORTAL_CUSTOMER_NO_PHONE, PORTAL_PHONE_REQUIRED or PORTAL_CODE_NOT_APPLICABLE.',
  )
  @ApiProblemResponse(429, 'TOO_MANY_REQUESTS.')
  issue(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'customer.portal_invite');
    return guarded(this.service.issue(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post('code/:codeId/reveal')
  @HttpCode(200)
  @RequirePermission('customer.portal_code_view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'revealCustomerPortalCode' })
  @ApiParam(uuidParam)
  @ApiParam({ name: 'codeId', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ schema: schema(shared.portalStaffCodeRevealSchema) })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND or PORTAL_UNAVAILABLE.')
  @ApiProblemResponse(409, 'PORTAL_CODE_UNAVAILABLE.')
  reveal(@Req() req: Request, @Param('id') id: string, @Param('codeId') codeId: string) {
    scopeAccessOf(req, 'customer.portal_code_view');
    return guarded(this.service.reveal(actorOf(req), id, codeId, auditContextOf(req)));
  }

  @Post('revoke')
  @HttpCode(200)
  @RequirePermission('customer.portal_invite')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'revokeCustomerPortalSessions' })
  @ApiParam(uuidParam)
  @ApiOkResponse({ schema: schema(shared.portalStaffRevokeSchema) })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND or PORTAL_UNAVAILABLE.')
  revoke(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'customer.portal_invite');
    return guarded(this.service.revoke(actorOf(req), id));
  }
}
