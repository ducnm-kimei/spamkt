// S13-04a: portal customer consent routes (session cookie only, never the staff JWT). The tenant
// comes from the Host and the customer from the session; nothing in the path or body names a
// customer. S13-04b adds the package clinical view.
import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiTags, type SchemaObject } from '@nestjs/swagger';
import {
  portalClinicalViewSchema,
  portalConsentBodySchema,
  portalConsentsSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { CustomerSession, customerPrincipalOf } from '../auth/customer-session.guard.js';
import { PortalClinicalService } from './portal-clinical.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;

@ApiTags('portal-clinical')
@Controller('portal/me')
export class PortalClinicalController {
  constructor(@Inject(PortalClinicalService) private readonly service: PortalClinicalService) {}

  @Get('consents')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalConsentsGet',
    summary: 'The signed-in customer clinical-view consent state and the label a grant must carry.',
  })
  @ApiOkResponse({ schema: schema(portalConsentsSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  consents(@Req() req: Request) {
    return guarded(this.service.consents(customerPrincipalOf(req)!));
  }

  @Post('consents')
  @Public()
  @CustomerSession()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalConsentRecord',
    summary:
      'Grant (on the label the customer saw) or withdraw the clinical-view consent; repeating the current state writes nothing.',
  })
  @ApiBody({ schema: schema(portalConsentBodySchema) })
  @ApiOkResponse({ schema: schema(portalConsentsSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(409, 'CONSENT_TEXT_CHANGED, CONSENT_TEXT_NOT_CONFIGURED, CONFLICT')
  record(@Req() req: Request, @Body() body: unknown) {
    return guarded(this.service.recordConsent(customerPrincipalOf(req)!, body));
  }

  @Get('packages/:id/clinical')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPackageClinical',
    summary:
      'The signed-in customer clinical view of one package (skin profile and, per session, the metrics, notes and photos marked for the customer); needs both consents.',
  })
  @ApiOkResponse({ schema: schema(portalClinicalViewSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(403, 'CONSENT_REQUIRED')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  clinical(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.service.view(customerPrincipalOf(req)!, id));
  }
}
