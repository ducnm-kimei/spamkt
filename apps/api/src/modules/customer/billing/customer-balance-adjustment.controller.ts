// S33-04a: the balance adjustment routes (add with a reason, void). The guard gates
// customer.refund; the service reloads permissions and scope in its transaction, parses the body and
// answers the scoped 404, 422 and 409. The reason is never in an answer. no-store.
import { Controller, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { CustomerBalanceAdjustmentService } from './customer-balance-adjustment.service.js';

const UUID = { format: 'uuid' } as const;
const G = shared.CUSTOMER_BALANCE_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const DENIED = 'Missing customer.refund or customer.view (PERMISSION_DENIED).';
const NOT_FOUND = `Unknown, another customer, out of scope, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const GID_PARAM = { name: 'gid', schema: { type: 'string', format: 'uuid' } } as const;
const REASON = {
  minLength: 1,
  maxLength: shared.BILLING_REASON_MAX,
  description: 'Trimmed; 1-300 characters. Kept in the ledger, never returned.',
} as const;

export class AdjustCustomerBalanceBodyDto {
  @ApiProperty({ ...UUID, description: 'The active branch the balance is given at.' })
  branchId!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.MAX_PAYMENT_VND }) amountVnd!: number;
  @ApiProperty(REASON) reason!: string;
}

export class VoidBalanceAdjustmentBodyDto {
  @ApiProperty(REASON) reason!: string;
}

export class BalanceAdjustmentDto implements shared.BalanceAdjustment {
  @ApiProperty(UUID) grantId!: string;
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) amountVnd!: number;
  @ApiProperty({ enum: ['open', 'voided'] }) status!: shared.BalanceAdjustment['status'];
}

export const CUSTOMER_BALANCE_ADJUSTMENT_MODELS = {
  AdjustCustomerBalanceBodyDto,
  VoidBalanceAdjustmentBodyDto,
  BalanceAdjustmentDto,
};

@ApiTags('customers')
@Controller('customers')
export class CustomerBalanceAdjustmentController {
  constructor(
    @Inject(CustomerBalanceAdjustmentService)
    private readonly adjustments: CustomerBalanceAdjustmentService,
  ) {}

  @Post(':id/balance-adjustments')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.refund')
  @ApiOperation({
    operationId: 'adjustCustomerBalance',
    description:
      "Adds balance to the customer with a reason. The balance never expires and is never paid out in cash; it is not money collected and not revenue. This call is not idempotent: every call adds balance again. A merged profile's balance goes to the kept customer.",
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: AdjustCustomerBalanceBodyDto })
  @ApiCreatedResponse({ type: BalanceAdjustmentDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    422,
    `${shared.CUSTOMER_ORDER_ERROR_CODES.BRANCH_UNAVAILABLE}: the branch is archived or unknown.`,
  )
  async adjust(@Req() req: Request, @Param('id') id: string): Promise<shared.BalanceAdjustment> {
    scopeAccessOf(req, 'customer.refund');
    return guarded(
      this.adjustments.adjust(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/balance-adjustments/:gid/void')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.refund')
  @ApiOperation({
    operationId: 'voidCustomerBalanceAdjustment',
    description:
      'Voids a balance adjustment once with a reason, taking all of it back. Only an adjustment that was not spent at all can be voided.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(GID_PARAM)
  @ApiBody({ type: VoidBalanceAdjustmentBodyDto })
  @ApiCreatedResponse({ type: BalanceAdjustmentDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${G.GRANT_IN_USE} (some of it was spent), ${G.GRANT_ALREADY_CLOSED}, ${G.GRANT_NOT_ADJUSTMENT} (balance from a voucher, a session conversion or a return).`,
  )
  async void(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('gid') gid: string,
  ): Promise<shared.BalanceAdjustment> {
    scopeAccessOf(req, 'customer.refund');
    return guarded(
      this.adjustments.void(actorOf(req), id, gid, req.body as unknown, auditContextOf(req)),
    );
  }
}
