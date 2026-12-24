// S13-05a: portal customer package routes (session cookie only, never the staff JWT). The tenant
// comes from the Host and the customer from the session; nothing in the path names a customer.
import { Controller, Get, Header, Inject, Param, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags, type SchemaObject } from '@nestjs/swagger';
import {
  portalPackageDetailSchema,
  portalPackageListSchema,
  portalPackageSessionListSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { CustomerSession, customerPrincipalOf } from '../auth/customer-session.guard.js';
import { PortalPackagesService } from './portal-packages.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;

@ApiTags('portal-packages')
@Controller('portal/me')
export class PortalPackagesController {
  constructor(@Inject(PortalPackagesService) private readonly service: PortalPackagesService) {}

  @Get('packages')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPackageList',
    summary: 'The signed-in customer packages (newest first) with a summary of the live ones.',
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({ schema: schema(portalPackageListSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE')
  @ApiProblemResponse(422, 'BAD_REQUEST')
  packages(@Req() req: Request, @Query() query: unknown) {
    return guarded(this.service.list(customerPrincipalOf(req)!, query));
  }

  @Get('packages/:id')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPackageGet',
    summary:
      'One package of the signed-in customer: progress per item, upcoming appointments and the reminder text.',
  })
  @ApiOkResponse({ schema: schema(portalPackageDetailSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  get(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.service.get(customerPrincipalOf(req)!, id));
  }

  @Get('packages/:id/sessions')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalPackageSessions',
    summary: 'Timeline of the done sessions of one package, newest first (cursor paged).',
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiOkResponse({ schema: schema(portalPackageSessionListSchema) })
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'NOT_FOUND, PORTAL_UNAVAILABLE')
  @ApiProblemResponse(422, 'BAD_REQUEST')
  sessions(@Req() req: Request, @Param('id') id: string, @Query() query: unknown) {
    return guarded(this.service.sessions(customerPrincipalOf(req)!, id, query));
  }
}
