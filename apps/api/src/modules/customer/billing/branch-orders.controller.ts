// S25-05a: GET /orders, the recent orders of one branch ("Bán lẻ"). The guard gates
// customer.view; the service reloads permissions and the customer scope in its transaction and
// answers 400. Contact numbers are never in the answer. no-store.
import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { CustomerOrderDto } from './customer-billing.controller.js';
import { BranchOrderService } from './branch-order.service.js';

const UUID = { format: 'uuid' } as const;
const query = (name: string, schema: SchemaObject, required = false) => ({
  name,
  required,
  schema,
});

export class BranchOrderDto extends CustomerOrderDto implements shared.BranchOrder {
  @ApiProperty({ ...UUID, description: "The kept customer (a merged profile's target)." })
  customerId!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Digits that look like a number are masked.',
  })
  customerName!: string | null;
}

export class BranchOrderListDto implements shared.BranchOrderList {
  @ApiProperty({ type: [BranchOrderDto], maxItems: shared.ORDER_PAGE_MAX })
  items!: BranchOrderDto[];
  @ApiProperty({ type: String, nullable: true, maxLength: 200 })
  nextCursor!: string | null;
}

export const BRANCH_ORDER_MODELS = { BranchOrderDto, BranchOrderListDto };

@ApiTags('customers')
@Controller('orders')
export class BranchOrdersController {
  constructor(@Inject(BranchOrderService) private readonly orders: BranchOrderService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'listBranchOrders',
    description:
      'Recent orders of one branch, newest first, at most 50 per page; only orders of customers in the caller customer.view scope. from/to are Vietnam calendar days, inclusive. No contact number.',
  })
  @ApiQuery(query('branchId', { type: 'string', format: 'uuid' }, true))
  @ApiQuery(query('from', { type: 'string', format: 'date' }))
  @ApiQuery(query('to', { type: 'string', format: 'date' }))
  @ApiQuery(query('createdBy', { type: 'string', format: 'uuid' }))
  @ApiQuery(query('cursor', { type: 'string', maxLength: 200 }))
  @ApiQuery(
    query('limit', {
      type: 'integer',
      minimum: 1,
      maximum: shared.ORDER_PAGE_MAX,
      default: shared.ORDER_PAGE_DEFAULT,
    }),
  )
  @ApiOkResponse({ type: BranchOrderListDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  async list(@Req() req: Request): Promise<shared.BranchOrderList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.orders.list(actorOf(req), req.query));
  }
}
