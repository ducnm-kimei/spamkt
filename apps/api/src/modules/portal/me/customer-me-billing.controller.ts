// S20-04a: GET /portal/me/orders. Customer from the session cookie only; phase 2 plan feature.
import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags, type SchemaObject } from '@nestjs/swagger';
import {
  PORTAL_ORDER_TABS,
  portalBalanceHistorySchema,
  portalOrderListSchema,
  portalPaymentListSchema,
  portalTreatmentHistorySchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Public } from '../../../platform/security/route-access.js';
import { CustomerSession, customerPrincipalOf } from '../auth/customer-session.guard.js';
import { CustomerMeBillingService } from './customer-me-billing.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0' }) as unknown as SchemaObject;

@ApiTags('portal-billing')
@Controller('portal')
export class CustomerMeBillingController {
  constructor(
    @Inject(CustomerMeBillingService) private readonly service: CustomerMeBillingService,
  ) {}

  @Get('me/orders')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalMeOrders',
    summary: 'Order history and total spent of the signed-in customer (phase 2 plan only).',
  })
  @ApiQuery({ name: 'tab', required: false, enum: [...PORTAL_ORDER_TABS] })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
  })
  @ApiOkResponse({ schema: schema(portalOrderListSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, or NOT_FOUND when phase 2 is off')
  async orders(@Req() req: Request) {
    return guarded(this.service.orders(customerPrincipalOf(req)!, req.query));
  }

  @Get('me/treatment-history')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalMeTreatmentHistory',
    summary:
      'Treatment history (purchased packages and completed single-service appointments) of the signed-in customer (phase 2 plan only).',
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
  })
  @ApiOkResponse({ schema: schema(portalTreatmentHistorySchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, or NOT_FOUND when phase 2 is off')
  async treatmentHistory(@Req() req: Request) {
    return guarded(this.service.treatmentHistory(customerPrincipalOf(req)!, req.query));
  }

  @Get('me/payments')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalMePayments',
    summary: 'Payment and reversal history of the signed-in customer (phase 2 plan only).',
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
  })
  @ApiOkResponse({ schema: schema(portalPaymentListSchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, or NOT_FOUND when phase 2 is off')
  async payments(@Req() req: Request) {
    return guarded(this.service.payments(customerPrincipalOf(req)!, req.query));
  }

  @Get('me/balance-history')
  @Public()
  @CustomerSession()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    operationId: 'portalMeBalanceHistory',
    summary:
      'Balance granted, spent, expired and voided for the signed-in customer (phase 2 plan only).',
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
  })
  @ApiOkResponse({ schema: schema(portalBalanceHistorySchema) })
  @ApiProblemResponse(400, 'BAD_REQUEST')
  @ApiProblemResponse(401, 'PORTAL_SESSION_INVALID')
  @ApiProblemResponse(404, 'PORTAL_UNAVAILABLE, or NOT_FOUND when phase 2 is off')
  async balanceHistory(@Req() req: Request) {
    return guarded(this.service.balanceHistory(customerPrincipalOf(req)!, req.query));
  }
}
