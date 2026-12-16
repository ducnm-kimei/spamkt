// S19-03b: the customer order routes (list, create, cancel). The guard gates the route permission;
// the service reloads permissions and scope in its transaction, parses bodies and answers the
// scoped 404, 400, 422 and 409; audit and masking stay in the service. Every route is no-store.
import { Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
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
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { CustomerOrderService } from './customer-order.service.js';

const UUID = { format: 'uuid' } as const;
const C = shared.CUSTOMER_ORDER_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const NOT_FOUND = `Unknown, another customer, out of scope, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const OID_PARAM = { name: 'oid', schema: { type: 'string', format: 'uuid' } } as const;
const query = (name: string, schema: SchemaObject) => ({ name, required: false, schema });

export class CustomerOrderItemDto implements shared.CustomerOrderItem {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_ORDER_ITEM_KINDS] })
  kind!: shared.CustomerOrderItem['kind'];
  @ApiProperty({ ...UUID, type: String, nullable: true }) serviceId!: string | null;
  @ApiProperty({ type: String, nullable: true }) serviceName!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) customerPackageId!: string | null;
  @ApiProperty({ type: 'integer', minimum: 0 }) unitPriceVnd!: number;
}

export class CustomerOrderDto implements shared.CustomerOrder {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty() branchName!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_ORDER_STATUSES] })
  status!: shared.CustomerOrder['status'];
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Raw reason stored; phones masked in the answer.',
  })
  cancelReason!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty(UUID) createdBy!: string;
  @ApiProperty({ type: String, nullable: true }) createdByName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) totalVnd!: number;
  @ApiProperty({ type: [CustomerOrderItemDto] }) items!: CustomerOrderItemDto[];
}

export class CustomerOrderListDto implements shared.CustomerOrderList {
  @ApiProperty({ type: [CustomerOrderDto], maxItems: shared.ORDER_PAGE_MAX })
  items!: CustomerOrderDto[];
  @ApiProperty({ type: String, nullable: true, maxLength: 200 })
  nextCursor!: string | null;
}

export class CreateCustomerOrderItemDto {
  @ApiProperty({ enum: [...shared.CUSTOMER_ORDER_ITEM_KINDS] })
  kind!: shared.CustomerOrder['items'][number]['kind'];
  @ApiProperty({ ...UUID, required: false, description: 'Required for a service line.' })
  serviceId?: string;
  @ApiProperty({ ...UUID, required: false, description: 'Required for a package line.' })
  customerPackageId?: string;
  @ApiProperty({ type: 'integer', minimum: 0, maximum: shared.MAX_UNIT_PRICE_VND })
  unitPriceVnd!: number;
}

export class CreateCustomerOrderBodyDto {
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty({
    type: [CreateCustomerOrderItemDto],
    minItems: shared.ORDER_ITEMS_MIN,
    maxItems: shared.ORDER_ITEMS_MAX,
  })
  items!: CreateCustomerOrderItemDto[];
}

export class CancelCustomerOrderBodyDto {
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters.',
  })
  reason!: string;
}

export const CUSTOMER_BILLING_MODELS = {
  CustomerOrderItemDto,
  CustomerOrderDto,
  CustomerOrderListDto,
  CreateCustomerOrderItemDto,
  CreateCustomerOrderBodyDto,
  CancelCustomerOrderBodyDto,
};

@ApiTags('customers')
@Controller('customers')
export class CustomerBillingController {
  constructor(@Inject(CustomerOrderService) private readonly orders: CustomerOrderService) {}

  @Get(':id/orders')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'listCustomerOrders',
    description:
      'Newest first, at most 50 per page; a merged id is followed one step. Cancel reasons keep phones masked in text.',
  })
  @ApiParam(ID_PARAM)
  @ApiQuery(query('cursor', { type: 'string', maxLength: 200 }))
  @ApiQuery(
    query('limit', {
      type: 'integer',
      minimum: 1,
      maximum: shared.ORDER_PAGE_MAX,
      default: shared.ORDER_PAGE_DEFAULT,
    }),
  )
  @ApiOkResponse({ type: CustomerOrderListDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async list(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerOrderList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.orders.list(actorOf(req), id, req.query));
  }

  @Post(':id/orders')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.order')
  @ApiOperation({
    operationId: 'createCustomerOrder',
    description:
      'Creates an order for the customer; lines are immutable after creation (cancel and recreate to change them); not idempotent.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: CreateCustomerOrderBodyDto })
  @ApiCreatedResponse({ type: CustomerOrderDto })
  @ApiProblemResponse(
    400,
    `${BAD} Also 0 or 21 lines, or a unit price outside 0..${shared.MAX_UNIT_PRICE_VND}.`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.order or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    422,
    `${C.BRANCH_UNAVAILABLE}, ${C.ORDER_SERVICE_UNAVAILABLE}, ${C.ORDER_CUSTOMER_MISMATCH}`,
  )
  async create(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerOrder> {
    scopeAccessOf(req, 'customer.order');
    return guarded(this.orders.create(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/orders/:oid/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.order')
  @ApiOperation({
    operationId: 'cancelCustomerOrder',
    description:
      'Cancels an active order with a reason (stored raw, returned with phones masked); a second cancel answers 409 ORDER_NOT_EDITABLE.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(OID_PARAM)
  @ApiBody({ type: CancelCustomerOrderBodyDto })
  @ApiOkResponse({ type: CustomerOrderDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.order or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, `${C.ORDER_NOT_EDITABLE}: the order is already cancelled.`)
  async cancel(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('oid') oid: string,
  ): Promise<shared.CustomerOrder> {
    scopeAccessOf(req, 'customer.order');
    return guarded(
      this.orders.cancel(actorOf(req), id, oid, req.body as unknown, auditContextOf(req)),
    );
  }
}
