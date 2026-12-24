// S19-03b/S19-04b: the customer order routes (list, create, cancel; S33-03c: return, S33-05a: its history) and payment routes (record,
// reverse; S20-01a: payment list and debt summary). The guard gates the route permission; the service reloads permissions and scope in its
// transaction, parses bodies and answers the scoped 404, 400, 422 and 409; audit and masking stay
// in the service. Every route is no-store.
import {
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request, Response } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { CustomerPackageDto } from '../packages/customer-package.controller.js';
import { CustomerOrderReturnService } from './customer-order-return.service.js';
import { CustomerOrderService } from './customer-order.service.js';
import { CustomerPackageSaleService } from './customer-package-sale.service.js';
import { CustomerPaymentService } from './customer-payment.service.js';

const UUID = { format: 'uuid' } as const;
const C = shared.CUSTOMER_ORDER_ERROR_CODES;
const P = shared.CUSTOMER_PAYMENT_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const NOT_FOUND = `Unknown, another customer, out of scope, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const OID_PARAM = { name: 'oid', schema: { type: 'string', format: 'uuid' } } as const;
const PID_PARAM = { name: 'pid', schema: { type: 'string', format: 'uuid' } } as const;
const query = (name: string, schema: SchemaObject) => ({ name, required: false, schema });

export class CustomerOrderItemDto implements shared.CustomerOrderItem {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_ORDER_ITEM_KINDS] })
  kind!: shared.CustomerOrderItem['kind'];
  @ApiProperty({ ...UUID, type: String, nullable: true }) serviceId!: string | null;
  @ApiProperty({ type: String, nullable: true }) serviceName!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) customerPackageId!: string | null;
  @ApiProperty({ type: String, nullable: true }) packageTitle!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) productId!: string | null;
  @ApiProperty({ type: String, nullable: true }) productName!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) voucherId!: string | null;
  @ApiProperty({ type: String, nullable: true }) voucherName!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1, nullable: true }) faceValueVnd!: number | null;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 3650, nullable: true })
  validDays!: number | null;
  @ApiProperty({ type: 'integer', minimum: 0 }) unitPriceVnd!: number;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.ORDER_ITEM_QUANTITY_MAX })
  quantity!: number;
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
  @ApiProperty({ ...UUID, required: false, description: 'Required for a product line.' })
  productId?: string;
  @ApiProperty({
    ...UUID,
    required: false,
    description:
      'Required for a voucher line; the server copies name, face value and validity from the catalogue.',
  })
  voucherId?: string;
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    maximum: shared.ORDER_ITEM_QUANTITY_MAX,
    required: false,
    description: 'Required for a product line; not allowed on service/package/voucher lines.',
  })
  quantity?: number;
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
  @ApiPropertyOptional({
    ...UUID,
    description: 'Warehouse of the order branch (default: the branch default). Product lines only.',
  })
  warehouseId?: string;
}

export class CancelCustomerOrderBodyDto {
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description:
      'Trimmed; 1-300 characters. Also used as the reversal reason when reversePayments is true.',
  })
  reason!: string;
  @ApiPropertyOptional({
    type: Boolean,
    description:
      'Also reverses every unreversed payment linked to this order in the same transaction; needs customer.payment. General payments are not reversed. A reversal copies the original branch, method and amount.',
  })
  reversePayments?: boolean;
}

export class CreateOrderReturnLineDto {
  @ApiProperty({ ...UUID, description: 'A product or service line of this order.' })
  orderItemId!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    maximum: shared.ORDER_ITEM_QUANTITY_MAX,
    description:
      'How many units come back. Lines naming the same order line add up; with earlier returns the total cannot exceed the quantity bought.',
  })
  quantity!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_UNIT_PRICE_VND,
    description:
      'Total value of the whole line in VND, not per unit; granted as balance that never expires and is not paid out in cash. 0: no balance.',
  })
  valueVnd!: number;
  @ApiPropertyOptional({
    type: String,
    enum: [...shared.CUSTOMER_RETURN_HANDLINGS],
    nullable: true,
    description:
      'Required for a product line: restock (back to the lots it was sold from) or discard (no stock movement). Absent or null for a service line.',
  })
  handling?: shared.CustomerReturnHandling | null;
}

export class CreateOrderReturnBodyDto {
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters. Stored, never returned by this route.',
  })
  reason!: string;
  @ApiProperty({
    type: [CreateOrderReturnLineDto],
    minItems: 1,
    maxItems: shared.ORDER_RETURN_LINES_MAX,
  })
  lines!: CreateOrderReturnLineDto[];
}

export class OrderReturnLineDto {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Position in the request, from 1.' })
  lineNo!: number;
  @ApiProperty(UUID) orderItemId!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.ORDER_ITEM_QUANTITY_MAX })
  quantity!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_UNIT_PRICE_VND,
    description: 'Total value of the whole line, not per unit.',
  })
  valueVnd!: number;
  @ApiProperty({
    type: String,
    enum: [...shared.CUSTOMER_RETURN_HANDLINGS],
    nullable: true,
    description: 'null for a service line.',
  })
  handling!: shared.CustomerReturnHandling | null;
  @ApiProperty({
    ...UUID,
    type: String,
    nullable: true,
    description: 'The balance grant of this line; null when valueVnd is 0.',
  })
  grantId!: string | null;
}

export class OrderReturnDto implements shared.OrderReturn {
  @ApiProperty(UUID) orderId!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Balance granted by this return; not a cash refund.',
  })
  totalValueVnd!: number;
  @ApiProperty({
    type: [OrderReturnLineDto],
    minItems: 1,
    maxItems: shared.ORDER_RETURN_LINES_MAX,
  })
  lines!: OrderReturnLineDto[];
}

export class OrderReturnedLineDto {
  @ApiProperty(UUID) orderItemId!: string;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Returned so far, over every return.' })
  quantity!: number;
}

export class OrderReturnEntryDto implements shared.OrderReturnEntry {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) orderItemId!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.ORDER_ITEM_QUANTITY_MAX })
  quantity!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Total value of the whole line, not per unit.',
  })
  valueVnd!: number;
  @ApiProperty({
    type: String,
    enum: [...shared.CUSTOMER_RETURN_HANDLINGS],
    nullable: true,
    description: 'null for a service line.',
  })
  handling!: shared.CustomerReturnHandling | null;
  @ApiProperty({ description: 'Raw reason stored; phones masked in the answer.' }) reason!: string;
  @ApiProperty({ type: String, nullable: true }) actorName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

export class OrderReturnListDto implements shared.OrderReturnList {
  @ApiProperty({
    type: [OrderReturnedLineDto],
    maxItems: shared.ORDER_ITEMS_MAX,
    description:
      'Over every return of the order, whatever the page; lines never returned are absent.',
  })
  returned!: OrderReturnedLineDto[];
  @ApiProperty({
    type: String,
    enum: ['returned', 'converted'],
    nullable: true,
    description:
      'Why a cancel is refused: a line was returned, or package sessions were turned into balance and not undone. null otherwise, and on a cancelled order.',
  })
  cancelBlockedBy!: shared.OrderReturnList['cancelBlockedBy'];
  @ApiProperty({ type: [OrderReturnEntryDto], maxItems: shared.ORDER_PAGE_MAX })
  items!: OrderReturnEntryDto[];
  @ApiProperty({ type: String, nullable: true, maxLength: 200 })
  nextCursor!: string | null;
}

export class CustomerPaymentDto implements shared.CustomerPayment {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ ...UUID, type: String, nullable: true }) orderId!: string | null;
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty() branchName!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) amountVnd!: number;
  @ApiProperty({ enum: [...shared.CUSTOMER_PAYMENT_RECORD_METHODS] })
  method!: shared.CustomerPayment['method'];
  @ApiProperty({ enum: [...shared.CUSTOMER_PAYMENT_KINDS] })
  kind!: shared.CustomerPayment['kind'];
  @ApiProperty({ ...UUID, type: String, nullable: true }) reversesPaymentId!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Raw reason stored; phones masked in the answer.',
  })
  reason!: string | null;
  @ApiProperty(UUID) actorUserId!: string;
  @ApiProperty({ type: String, nullable: true }) actorName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty() reversed!: boolean;
}

export class CustomerPaymentListDto implements shared.CustomerPaymentList {
  @ApiProperty({ type: [CustomerPaymentDto], maxItems: shared.ORDER_PAGE_MAX })
  items!: CustomerPaymentDto[];
  @ApiProperty({ type: String, nullable: true, maxLength: 200 })
  nextCursor!: string | null;
}

export class BillingGrantDto implements shared.BillingGrant {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) amountVnd!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Still spendable; 0 once the grant is closed or past its last day.',
  })
  remainingVnd!: number;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: '^\\d{4}-\\d{2}-\\d{2}$',
    description: 'Last day the grant can be spent (inclusive, Vietnam time); null: never expires.',
  })
  expiresOn!: string | null;
  @ApiProperty({ description: 'Server-computed: not closed and not past expiresOn.' })
  open!: boolean;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Name of the voucher as sold (phone numbers masked); null for a grant from another source.',
  })
  voucherName!: string | null;
}

export class CustomerDebtSummaryDto implements shared.BillingSummary {
  @ApiProperty({ type: 'integer', minimum: 0 }) orderedVnd!: number;
  @ApiProperty({ type: 'integer' }) collectedVnd!: number;
  @ApiProperty({
    type: 'integer',
    description: 'Ordered minus collected minus grantAppliedVnd; negative: prepaid.',
  })
  debtVnd!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) creditVnd!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description:
      'The whole spendable balance: cashCreditVnd + grantCreditVnd (can be applied as credit).',
  })
  creditAvailableVnd!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Cash collected but not yet allocated to active orders.',
  })
  cashCreditVnd!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Open grants minus what active orders spent from them; not collected cash.',
  })
  grantCreditVnd!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Grant balance spent on active orders; lowers debt, is not revenue.',
  })
  grantAppliedVnd!: number;
  @ApiProperty({
    type: [BillingGrantDto],
    description: 'Every grant: open ones first in spend order (earliest expiry, oldest, id).',
  })
  grants!: BillingGrantDto[];
}

export class CreditAllocationDto implements shared.CreditAllocation {
  @ApiProperty({
    ...UUID,
    type: String,
    nullable: true,
    description: 'The grant this slice was taken from; null: cash credit.',
  })
  grantId!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) amountVnd!: number;
}

export class RecordedCustomerPaymentDto
  extends CustomerPaymentDto
  implements shared.RecordedCustomerPayment
{
  @ApiPropertyOptional({
    type: [CreditAllocationDto],
    minItems: 1,
    description:
      'Only for method credit: how the amount was spent (grants first, then cash), matching the ledger rows. amountVnd is the whole amount; id is the first row.',
  })
  allocations?: CreditAllocationDto[];
}

export class RecordCustomerPaymentBodyDto {
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.MAX_PAYMENT_VND })
  amountVnd!: number;
  @ApiProperty({ enum: [...shared.CUSTOMER_PAYMENT_RECORD_METHODS] })
  method!: shared.CustomerPayment['method'];
  @ApiProperty({
    ...UUID,
    type: String,
    required: false,
    nullable: true,
    description:
      'Absent or null: a general payment not linked to an order. Required when method is credit.',
  })
  orderId?: string | null;
}

export class ReverseCustomerPaymentBodyDto {
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters.',
  })
  reason!: string;
}

export class CustomerPackageSalePaymentDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.MAX_PAYMENT_VND }) amountVnd!: number;
  @ApiProperty({ enum: [...shared.CUSTOMER_PAYMENT_METHODS] })
  method!: shared.CustomerPaymentMethod;
}

export class CustomerPackageSaleLineDto {
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_UNIT_PRICE_VND,
    required: false,
    description: 'Required with catalogPackageId; refused without.',
  })
  unitPriceVnd?: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_UNIT_PRICE_VND,
    required: false,
    description:
      'Required without catalogPackageId (every line then has priceVnd); refused with it.',
  })
  discountVnd?: number;
}

export class CustomerPackageSaleBodyDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'The body of POST /customers/{id}/packages (validated by its own schema).',
  })
  package!: Record<string, unknown>;
  @ApiProperty({ type: CustomerPackageSaleLineDto }) sale!: CustomerPackageSaleLineDto;
  @ApiProperty({ type: CustomerPackageSalePaymentDto, required: false, nullable: true })
  payment?: CustomerPackageSalePaymentDto | null;
}

export class CustomerPackageSaleDto implements shared.CustomerPackageSale {
  @ApiProperty({ type: CustomerPackageDto }) package!: CustomerPackageDto;
  @ApiProperty({ type: CustomerOrderDto }) order!: CustomerOrderDto;
  @ApiProperty({ type: CustomerPaymentDto, nullable: true }) payment!: CustomerPaymentDto | null;
}

export const CUSTOMER_BILLING_MODELS = {
  CustomerPackageSalePaymentDto,
  CustomerPackageSaleLineDto,
  CustomerPackageSaleBodyDto,
  CustomerPackageSaleDto,
  CustomerOrderItemDto,
  CustomerOrderDto,
  CustomerOrderListDto,
  CreateCustomerOrderItemDto,
  CreateCustomerOrderBodyDto,
  CancelCustomerOrderBodyDto,
  CreateOrderReturnLineDto,
  CreateOrderReturnBodyDto,
  OrderReturnLineDto,
  OrderReturnDto,
  OrderReturnedLineDto,
  OrderReturnEntryDto,
  OrderReturnListDto,
  CustomerPaymentDto,
  RecordedCustomerPaymentDto,
  CreditAllocationDto,
  BillingGrantDto,
  CustomerPaymentListDto,
  CustomerDebtSummaryDto,
  RecordCustomerPaymentBodyDto,
  ReverseCustomerPaymentBodyDto,
};

@ApiTags('customers')
@Controller('customers')
export class CustomerBillingController {
  constructor(
    @Inject(CustomerOrderService) private readonly orders: CustomerOrderService,
    @Inject(CustomerPaymentService) private readonly payments: CustomerPaymentService,
    @Inject(CustomerPackageSaleService) private readonly sales: CustomerPackageSaleService,
    @Inject(CustomerOrderReturnService) private readonly returns: CustomerOrderReturnService,
  ) {}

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
      'Creates an order for the customer; lines are immutable after creation (cancel and recreate to change them); idempotent only when Idempotency-Key is sent (per user).',
  })
  @ApiParam(ID_PARAM)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    schema: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[\\x21-\\x7e]{1,100}$' },
  })
  @ApiBody({ type: CreateCustomerOrderBodyDto })
  @ApiCreatedResponse({ type: CustomerOrderDto })
  @ApiOkResponse({
    type: CustomerOrderDto,
    description:
      'Idempotent replay: same Idempotency-Key and body as an earlier create by the same user.',
  })
  @ApiProblemResponse(
    400,
    `${BAD} Also 0 or 21 lines, a unit price outside 0..${shared.MAX_UNIT_PRICE_VND} (a voucher line: 1..${shared.MAX_UNIT_PRICE_VND}), a repeated productId, a quantity outside 1..${shared.ORDER_ITEM_QUANTITY_MAX}, a line total above the maximum or an Idempotency-Key outside 1..100 printable ASCII.`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.order or customer.view (PERMISSION_DENIED); a product line also needs inventory.view or inventory.manage (PERMISSION_DENIED) and an inventory plan (INVENTORY_DISABLED).',
  )
  @ApiProblemResponse(
    404,
    `${NOT_FOUND} Also a product line whose inventory coverage lacks the order branch.`,
  )
  @ApiProblemResponse(
    422,
    `${C.BRANCH_UNAVAILABLE}, ${C.ORDER_SERVICE_UNAVAILABLE}, ${C.ORDER_CUSTOMER_MISMATCH}, ${C.ORDER_PACKAGE_UNAVAILABLE}, ${C.ORDER_PRODUCT_UNAVAILABLE}, ${C.ORDER_VOUCHER_UNAVAILABLE}, ${C.ORDER_VOUCHER_MIXED} (voucher lines cannot share an order with other lines), ${C.ORDER_WAREHOUSE_REQUIRED}, ${C.ORDER_WAREHOUSE_UNAVAILABLE}, ${C.ORDER_INSUFFICIENT_STOCK} (details.shortages lists other in-scope warehouses), ${C.ORDER_TOO_MANY_LOTS}`,
  )
  @ApiProblemResponse(
    409,
    `${C.ORDER_PACKAGE_ALREADY_SOLD}: a package is repeated in the body or already on an active order. ${C.ORDER_VOUCHER_PRICE_CHANGED}: a voucher line's unitPriceVnd differs from the catalogue sale price (the server copies the name, face value and validity into the line). Product lines: INSUFFICIENT_STOCK when a concurrent sale took the stock. ${shared.INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED}: the key was used with another body.`,
  )
  async create(
    @Req() req: Request,
    @Param('id') id: string,
    @Headers('idempotency-key') key: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<shared.CustomerOrder> {
    scopeAccessOf(req, 'customer.order');
    const idempotencyKey = typeof key === 'string' ? key : undefined;
    return guarded(
      this.orders.createKeyed(
        actorOf(req),
        id,
        req.body as unknown,
        idempotencyKey,
        auditContextOf(req),
      ),
    ).then((result) => {
      response.status(result.replayed ? 200 : 201);
      return result.order;
    });
  }

  @Post(':id/package-sales')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.package')
  @ApiOperation({
    operationId: 'createCustomerPackageSale',
    description:
      'Atomic: creates the package, a one-line package order and an optional payment in one transaction (all or nothing); not idempotent. Needs customer.package and customer.order, plus customer.payment when a payment is sent.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: CustomerPackageSaleBodyDto })
  @ApiCreatedResponse({ type: CustomerPackageSaleDto })
  @ApiProblemResponse(400, `${BAD} Also an unknown field or an order id in the body.`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.package, customer.order, customer.view, or customer.payment when a payment is sent (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${C.ORDER_PACKAGE_ALREADY_SOLD}, or a package conflict of POST /customers/{id}/packages.`,
  )
  @ApiProblemResponse(
    422,
    `${C.BRANCH_UNAVAILABLE}, or a package refusal of POST /customers/{id}/packages.`,
  )
  async createPackageSale(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.CustomerPackageSale> {
    scopeAccessOf(req, 'customer.package');
    return guarded(this.sales.create(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/orders/:oid/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.order')
  @ApiOperation({
    operationId: 'cancelCustomerOrder',
    description:
      'Cancels an active order with a reason (stored raw, returned with phones masked); a second cancel answers 409 ORDER_NOT_EDITABLE. A product order also posts a reversal of its sale document in the same transaction. With reversePayments true, also reverses every unreversed payment linked to the order in the same transaction, using the cancel reason; general payments are not reversed. Needs customer.payment.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(OID_PARAM)
  @ApiBody({ type: CancelCustomerOrderBodyDto })
  @ApiOkResponse({ type: CustomerOrderDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.order or customer.view (PERMISSION_DENIED); reversePayments needs customer.payment (PERMISSION_DENIED); an order that sold products also needs inventory.view or inventory.manage (PERMISSION_DENIED); voiding a voucher grant also needs customer.refund (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(
    404,
    `${NOT_FOUND} Also an order whose branch is outside the caller's inventory coverage, or a linked payment branch outside the caller's payment write scope.`,
  )
  @ApiProblemResponse(
    409,
    `${C.ORDER_NOT_EDITABLE}: the order is already cancelled, has a returned line or has package sessions converted to balance and not undone. ${C.VOUCHER_IN_USE}: balance granted by this voucher order was already spent; nothing changes. ${C.VOUCHER_EXPIRED}: the voucher is past its last day, so the sale cannot be undone.`,
  )
  @ApiProblemResponse(
    422,
    'WAREHOUSE_ARCHIVED or PRODUCT_ARCHIVED: the sold product or warehouse is archived; unarchive it first, the order stays active.',
  )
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

  @Get(':id/orders/:oid/returns')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'listCustomerOrderReturns',
    description:
      'Returns of one order, newest first, at most 50 per page; a merged id is followed one step. returned counts every return of the order, whatever the page. cancelBlockedBy says why a cancel would be refused. Reasons keep phones masked in text.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(OID_PARAM)
  @ApiQuery(query('cursor', { type: 'string', maxLength: 200 }))
  @ApiQuery(
    query('limit', {
      type: 'integer',
      minimum: 1,
      maximum: shared.ORDER_PAGE_MAX,
      default: shared.ORDER_PAGE_DEFAULT,
    }),
  )
  @ApiOkResponse({ type: OrderReturnListDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async listReturns(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('oid') oid: string,
  ): Promise<shared.OrderReturnList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.returns.list(actorOf(req), id, oid, req.query));
  }

  @Post(':id/orders/:oid/returns')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.refund')
  @ApiOperation({
    operationId: 'createCustomerOrderReturn',
    description:
      "Returns part of a fully paid active order in one transaction. valueVnd is the total of each line, not per unit, and is added to the customer's balance: it never expires and is never paid out in cash. Restocked goods go back to the lots they were sold from; discarded goods and services do not touch stock. The order, the money collected and the revenue do not change. Idempotent per user through the required Idempotency-Key. Afterwards the order cannot be cancelled, and one of its payments can be reversed only if the order stays fully paid without it.",
  })
  @ApiParam(ID_PARAM)
  @ApiParam(OID_PARAM)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[\\x21-\\x7e]{1,100}$' },
  })
  @ApiBody({ type: CreateOrderReturnBodyDto })
  @ApiCreatedResponse({ type: OrderReturnDto })
  @ApiOkResponse({
    type: OrderReturnDto,
    description:
      'Idempotent replay: same Idempotency-Key, order and body as an earlier return by the same user; nothing is written.',
  })
  @ApiProblemResponse(
    400,
    `${BAD} Also 0 or more than ${shared.ORDER_RETURN_LINES_MAX} lines, a quantity outside 1..${shared.ORDER_ITEM_QUANTITY_MAX}, a value outside 0..${shared.MAX_UNIT_PRICE_VND}, or an Idempotency-Key that is missing or outside 1..100 printable ASCII.`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.refund or customer.view (PERMISSION_DENIED); a restock line also needs inventory.view or inventory.manage (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(
    404,
    `${NOT_FOUND} Also a restock line when the caller's inventory coverage lacks the order branch.`,
  )
  @ApiProblemResponse(
    409,
    `${C.ORDER_NOT_EDITABLE}: the order is cancelled. ${C.ORDER_RETURN_UNPAID}: the order is not fully paid. ${C.RETURN_QUANTITY_EXCEEDED}: more than was bought, counting earlier returns. ${shared.INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED}: the key was used for another return.`,
  )
  @ApiProblemResponse(
    422,
    `${C.RETURN_ITEM_NOT_FOUND}: not a line of this order. ${C.RETURN_ITEM_NOT_RETURNABLE}: a package or voucher line. ${C.RETURN_HANDLING_INVALID}: a product line without handling or a service line with one. WAREHOUSE_ARCHIVED or PRODUCT_ARCHIVED: unarchive it first, or discard the goods.`,
  )
  async createReturn(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('oid') oid: string,
    @Headers('idempotency-key') key: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<shared.OrderReturn> {
    scopeAccessOf(req, 'customer.refund');
    const result = await guarded(
      this.returns.create(
        actorOf(req),
        id,
        oid,
        req.body as unknown,
        typeof key === 'string' ? key : undefined,
        auditContextOf(req),
      ),
    );
    response.status(result.replayed ? 200 : 201);
    return result.orderReturn;
  }

  @Get(':id/payments')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'listCustomerPayments',
    description:
      'Payments and reversals, newest first, at most 50 per page; a merged id is followed one step. Reasons keep phones masked in text.',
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
  @ApiOkResponse({ type: CustomerPaymentListDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async listPayments(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.CustomerPaymentList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.payments.list(actorOf(req), id, req.query));
  }

  @Get(':id/billing')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'getCustomerBilling',
    description:
      'Debt totals from the ledger: ordered (active orders), collected, debt and credit in VND, plus creditAvailableVnd (the whole balance: unallocated cash and open grants), its two sources cashCreditVnd and grantCreditVnd, grantAppliedVnd (grant balance spent on active orders) and every grant; a merged id is followed one step.',
  })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: CustomerDebtSummaryDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async billing(@Req() req: Request, @Param('id') id: string): Promise<shared.BillingSummary> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.payments.balance(actorOf(req), id));
  }

  @Post(':id/payments')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.payment')
  @ApiOperation({
    operationId: 'recordCustomerPayment',
    description:
      'Records a cash payment for the customer (order-linked or general), or with method credit applies the balance to one active order (open grants first, then cash credit) without collecting cash or counting revenue, and answers with allocations; not idempotent.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: RecordCustomerPaymentBodyDto })
  @ApiCreatedResponse({ type: RecordedCustomerPaymentDto })
  @ApiProblemResponse(
    400,
    `${BAD} Also an amount outside 1..${shared.MAX_PAYMENT_VND}, an unknown method, a credit without orderId or an unknown field.`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.payment or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${C.ORDER_NOT_EDITABLE}: the linked order is already cancelled. ${P.VOUCHER_VOIDED}: the voucher of this order was voided; cancel it and sell a new one. ${P.VOUCHER_EXPIRED}: the voucher is past its last day, so no balance can be granted.`,
  )
  @ApiProblemResponse(
    422,
    `${C.BRANCH_UNAVAILABLE}, ${C.ORDER_CUSTOMER_MISMATCH}, ${P.CREDIT_INSUFFICIENT}, ${P.CREDIT_EXCEEDS_REMAINING}`,
  )
  async record(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.RecordedCustomerPayment> {
    scopeAccessOf(req, 'customer.payment');
    return guarded(
      this.payments.record(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/payments/:pid/reverse')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.payment')
  @ApiOperation({
    operationId: 'reverseCustomerPayment',
    description:
      'Reverses a payment once with a reason (stored raw, returned with phones masked); a second reverse answers 409 PAYMENT_ALREADY_REVERSED. Refused with 409 PAYMENT_CREDIT_IN_USE when another active order still uses credit from this payment.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiBody({ type: ReverseCustomerPaymentBodyDto })
  @ApiCreatedResponse({ type: CustomerPaymentDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.payment or customer.view (PERMISSION_DENIED); voiding a voucher grant also needs customer.refund (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${P.PAYMENT_ALREADY_REVERSED}, ${P.PAYMENT_NOT_REVERSIBLE} (not a payment, or the order has a returned line or package sessions converted to balance and not undone, and would no longer be fully paid), ${P.PAYMENT_CREDIT_IN_USE}, ${P.VOUCHER_IN_USE} (balance granted by the voucher order was already spent). ${P.VOUCHER_EXPIRED}: the voucher is past its last day, so the sale cannot be undone.`,
  )
  async reverse(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
  ): Promise<shared.CustomerPayment> {
    scopeAccessOf(req, 'customer.payment');
    return guarded(
      this.payments.reverse(actorOf(req), id, pid, req.body as unknown, auditContextOf(req)),
    );
  }
}
