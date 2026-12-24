import { Controller, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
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
import { ConversationPortalCodeService } from './conversation-portal-code.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;

// S24-03a3: issue a portal counter code from a 1-1 Zalo conversation and send it to the customer.
@ApiTags('customer-portal-staff')
@Controller('conversations/:id/portal-code')
export class ConversationPortalCodeController {
  constructor(
    @Inject(ConversationPortalCodeService) private readonly service: ConversationPortalCodeService,
  ) {}

  @Post()
  @HttpCode(201)
  @RequirePermission('customer.portal_invite')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'issueConversationPortalCode' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ schema: schema(shared.portalConversationCodeBodySchema) })
  @ApiCreatedResponse({ schema: schema(shared.portalConversationCodeSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST.')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED or PORTAL_DISABLED.')
  @ApiProblemResponse(404, 'NOT_FOUND or PORTAL_UNAVAILABLE.')
  @ApiProblemResponse(
    409,
    'PORTAL_CONFIRM_MISMATCH, PORTAL_CONVERSATION_NOT_ELIGIBLE, PORTAL_CHANNEL_UNAVAILABLE, PORTAL_CUSTOMER_NO_PHONE, PORTAL_PHONE_REQUIRED or PORTAL_CODE_NOT_APPLICABLE.',
  )
  @ApiProblemResponse(429, 'TOO_MANY_REQUESTS.')
  issue(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'customer.portal_invite');
    return guarded(this.service.issue(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
}
