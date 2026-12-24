// S19-05a; permissions.md §2, §8; CLAUDE.md invariants 1, 2, 7: report.view (all/branch/own; 403
// without) scope + UI branch filter go to the SQL: out of scope is not counted (200, aggregates).
// Numbers, ids and staff/branch names only; no customer name, phone or id; no-store.
import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  type CustomerBalanceReport,
  type CustomerDebtReport,
  customerDebtReportQuerySchema,
  REVENUE_BEST_SELLERS_MAX,
  REVENUE_LINE_KINDS,
  REVENUE_REPORT_DEFAULT_DAYS,
  REVENUE_REPORT_MAX_DAYS,
  REVENUE_REPORT_MAX_ROWS,
  REVENUE_REPORT_TIME_ZONE,
  type ReturnsConversionsReport,
  type RevenueReport,
  revenueReportQuerySchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { INVALID_BRANCH_FILTER, parseBranchFilter } from '../rbac/scope-sql.js';
import { BillingReportService } from './billing-report.service.js';

const VND = { type: 'integer', description: 'VND; may be negative (reversals).' } as const;

export class RevenueReportBranchDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty() branchName!: string;
  @ApiProperty(VND) netVnd!: number;
}

export class RevenueReportStaffDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() name!: string;
  @ApiProperty(VND) netVnd!: number;
}

export class RevenueReportKindDto {
  @ApiProperty({ enum: REVENUE_LINE_KINDS }) kind!: (typeof REVENUE_LINE_KINDS)[number];
  @ApiProperty(VND) netVnd!: number;
}

export class RevenueReportBestSellerDto {
  @ApiProperty({ format: 'uuid' }) productId!: string;
  @ApiProperty() name!: string;
  @ApiProperty(VND) collectedVnd!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) soldQuantity!: number;
}

export class RevenueReportProductProfitDto {
  @ApiProperty(VND) revenueWithCostVnd!: number;
  @ApiProperty(VND) costVnd!: number;
  @ApiProperty(VND) returnedCostVnd!: number;
  @ApiProperty(VND) grossProfitVnd!: number;
  @ApiProperty(VND) revenueWithoutCostVnd!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) linesWithoutCost!: number;
}

export class RevenueReportDto implements RevenueReport {
  @ApiProperty({ format: 'date' }) from!: string;
  @ApiProperty({ format: 'date' }) to!: string;
  @ApiProperty({ enum: [REVENUE_REPORT_TIME_ZONE] })
  timeZone!: typeof REVENUE_REPORT_TIME_ZONE;
  @ApiProperty(VND) totalVnd!: number;
  @ApiProperty({ type: [RevenueReportBranchDto], maxItems: REVENUE_REPORT_MAX_ROWS })
  byBranch!: RevenueReportBranchDto[];
  @ApiProperty({ type: [RevenueReportStaffDto], maxItems: REVENUE_REPORT_MAX_ROWS })
  byStaff!: RevenueReportStaffDto[];
  @ApiProperty({
    type: [RevenueReportKindDto],
    minItems: 4,
    maxItems: 4,
    description: 'Always service, package, product, voucher in this order.',
  })
  byKind!: RevenueReport['byKind'];
  @ApiProperty({ ...VND, description: 'Net cash of payments without an order or priced line.' })
  unallocatedVnd!: number;
  @ApiProperty({ type: [RevenueReportBestSellerDto], maxItems: REVENUE_BEST_SELLERS_MAX })
  bestSellers!: RevenueReportBestSellerDto[];
  @ApiProperty({
    type: RevenueReportProductProfitDto,
    required: false,
    description: 'present only with inventory.cost_view covering every branch of the report scope',
  })
  productProfit?: RevenueReportProductProfitDto;
}

const BALANCE_SPENT = {
  type: 'integer',
  description: 'Net VND spent on orders; negative when cancellations give more back.',
} as const;
const BALANCE_VND = { type: 'integer', description: 'VND of grant balance.' } as const;

export class CustomerBalanceReportBranchDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty() branchName!: string;
  @ApiProperty(BALANCE_VND) openingVnd!: number;
  @ApiProperty(BALANCE_VND) issuedVnd!: number;
  @ApiProperty(BALANCE_SPENT) spentVnd!: number;
  @ApiProperty(BALANCE_VND) expiredVnd!: number;
  @ApiProperty(BALANCE_VND) voidedVnd!: number;
  @ApiProperty(BALANCE_VND) closingVnd!: number;
}

export class CustomerBalanceReportDto implements CustomerBalanceReport {
  @ApiProperty({ format: 'date' }) from!: string;
  @ApiProperty({ format: 'date' }) to!: string;
  @ApiProperty({ enum: [REVENUE_REPORT_TIME_ZONE] })
  timeZone!: typeof REVENUE_REPORT_TIME_ZONE;
  @ApiProperty(BALANCE_VND) openingVnd!: number;
  @ApiProperty(BALANCE_VND) issuedVnd!: number;
  @ApiProperty(BALANCE_SPENT) spentVnd!: number;
  @ApiProperty(BALANCE_VND) expiredVnd!: number;
  @ApiProperty(BALANCE_VND) voidedVnd!: number;
  @ApiProperty(BALANCE_VND) closingVnd!: number;
  @ApiProperty({ type: [CustomerBalanceReportBranchDto], maxItems: REVENUE_REPORT_MAX_ROWS })
  byBranch!: CustomerBalanceReportBranchDto[];
}

const COUNT = { type: 'integer', minimum: 0 } as const;
const EXCHANGE_VND = { ...COUNT, description: 'VND.' } as const;

export class ReturnsConversionsReportBranchDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty() branchName!: string;
  @ApiProperty(COUNT) restockedQuantity!: number;
  @ApiProperty(COUNT) discardedQuantity!: number;
  @ApiProperty(COUNT) serviceQuantity!: number;
  @ApiProperty(EXCHANGE_VND) returnValueVnd!: number;
  @ApiProperty(COUNT) convertedSessions!: number;
  @ApiProperty(EXCHANGE_VND) conversionValueVnd!: number;
  @ApiProperty(COUNT) reversedSessions!: number;
  @ApiProperty(EXCHANGE_VND) reversedValueVnd!: number;
}

export class ReturnsConversionsReportDto implements ReturnsConversionsReport {
  @ApiProperty({ format: 'date' }) from!: string;
  @ApiProperty({ format: 'date' }) to!: string;
  @ApiProperty({ enum: [REVENUE_REPORT_TIME_ZONE] })
  timeZone!: typeof REVENUE_REPORT_TIME_ZONE;
  @ApiProperty(COUNT) restockedQuantity!: number;
  @ApiProperty(COUNT) discardedQuantity!: number;
  @ApiProperty(COUNT) serviceQuantity!: number;
  @ApiProperty(EXCHANGE_VND) returnValueVnd!: number;
  @ApiProperty(COUNT) convertedSessions!: number;
  @ApiProperty(EXCHANGE_VND) conversionValueVnd!: number;
  @ApiProperty(COUNT) reversedSessions!: number;
  @ApiProperty(EXCHANGE_VND) reversedValueVnd!: number;
  @ApiProperty({ type: [ReturnsConversionsReportBranchDto], maxItems: REVENUE_REPORT_MAX_ROWS })
  byBranch!: ReturnsConversionsReportBranchDto[];
}

export class CustomerDebtItemDto {
  @ApiProperty({ format: 'uuid' }) customerId!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Masked name; null when unnamed; never a phone number.',
  })
  name!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) debtVnd!: number;
}

export class CustomerDebtReportDto implements CustomerDebtReport {
  @ApiProperty({ type: [CustomerDebtItemDto], maxItems: 50 })
  items!: CustomerDebtItemDto[];
  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
  @ApiProperty({ type: 'integer', minimum: 0 })
  count!: number;
  @ApiProperty({ type: 'integer', minimum: 0 })
  totalDebtVnd!: number;
}

export const BILLING_REPORT_MODELS = {
  RevenueReportBranchDto,
  RevenueReportStaffDto,
  RevenueReportKindDto,
  RevenueReportBestSellerDto,
  RevenueReportProductProfitDto,
  RevenueReportDto,
  CustomerBalanceReportBranchDto,
  CustomerBalanceReportDto,
  ReturnsConversionsReportBranchDto,
  ReturnsConversionsReportDto,
  CustomerDebtItemDto,
  CustomerDebtReportDto,
};

@ApiTags('reports')
@Controller('reports')
export class BillingReportController {
  constructor(@Inject(BillingReportService) private readonly billing: BillingReportService) {}

  @Get('revenue')
  @RequirePermission('report.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getRevenueReport',
    summary: 'Cash-basis revenue by collecting branch and original collector, by Vietnam day.',
    description: `Days in ${REVENUE_REPORT_TIME_ZONE}; default the last ${REVENUE_REPORT_DEFAULT_DAYS} days to today, at most ${REVENUE_REPORT_MAX_DAYS}. Reversals are negative. Out-of-scope data is not counted. byKind splits each payment over the order lines by weight (unit price x quantity) with cumulative rounding, so a reversal cancels its original exactly; payments without an order go to unallocatedVnd; cash of a cancelled order stays. bestSellers soldQuantity is order-date basis. No customer name, phone or id.`,
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description: 'Comma-separated branch ids (or repeated); only narrows the scope.',
    schema: { type: 'string' },
  })
  @ApiOkResponse({ type: RevenueReportDto })
  @ApiProblemResponse(
    400,
    `Unknown key, malformed day, from after to or more than ${REVENUE_REPORT_MAX_DAYS} days (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing report.view (PERMISSION_DENIED).')
  async getRevenueReport(@Req() req: Request): Promise<RevenueReport> {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const branchFilter = parseBranchFilter(raw);
    const { branchIds: _ignored, ...rest } = raw;
    void _ignored;
    const query = revenueReportQuerySchema.safeParse(rest);
    if (!query.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'report.view', branchFilter);
    return guarded(this.billing.revenue(actorOf(req), access, query.data));
  }

  @Get('customer-balance')
  @RequirePermission('report.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCustomerBalanceReport',
    summary: 'Grant balance issued, spent, expired, voided and remaining, by Vietnam day.',
    description: `Days in ${REVENUE_REPORT_TIME_ZONE}; default the last ${REVENUE_REPORT_DEFAULT_DAYS} days to today, at most ${REVENUE_REPORT_MAX_DAYS}. Opening and closing are the balance left at the start and end of the period, on grants neither voided nor past their last day; a day still to come expires nothing. Issued is the value of the grants made in the period. spent, expired and voided are the change over the period; spent is net (credit of active orders from grants, cancelled orders give it back) and may be negative. spent is counted at the branch of the order, everything else at the branch of the grant, so opening + issued - spent - expired - voided = closing holds for the whole brand only. Not revenue. Out-of-scope data is not counted. No customer name, phone or id.`,
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description: 'Comma-separated branch ids (or repeated); only narrows the scope.',
    schema: { type: 'string' },
  })
  @ApiOkResponse({ type: CustomerBalanceReportDto })
  @ApiProblemResponse(
    400,
    `Unknown key, malformed day, from after to or more than ${REVENUE_REPORT_MAX_DAYS} days (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing report.view (PERMISSION_DENIED).')
  async getCustomerBalanceReport(@Req() req: Request): Promise<CustomerBalanceReport> {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const branchFilter = parseBranchFilter(raw);
    const { branchIds: _ignored, ...rest } = raw;
    void _ignored;
    const query = revenueReportQuerySchema.safeParse(rest);
    if (!query.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'report.view', branchFilter);
    return guarded(this.billing.customerBalance(actorOf(req), access, query.data));
  }

  @Get('returns-conversions')
  @RequirePermission('report.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getReturnsConversionsReport',
    summary: 'Goods returned and package sessions converted to balance, by Vietnam day.',
    description: `Days in ${REVENUE_REPORT_TIME_ZONE}; default the last ${REVENUE_REPORT_DEFAULT_DAYS} days to today, at most ${REVENUE_REPORT_MAX_DAYS}. Each return, conversion and reversal counts in the period it was made. A return is counted at its branch; a conversion and its reversal at the branch of the granted balance, or of the order that sold the package when it granted none. Not revenue. Out-of-scope data is not counted. No customer name, phone or id.`,
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description: 'Comma-separated branch ids (or repeated); only narrows the scope.',
    schema: { type: 'string' },
  })
  @ApiOkResponse({ type: ReturnsConversionsReportDto })
  @ApiProblemResponse(
    400,
    `Unknown key, malformed day, from after to or more than ${REVENUE_REPORT_MAX_DAYS} days (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing report.view (PERMISSION_DENIED).')
  async getReturnsConversionsReport(@Req() req: Request): Promise<ReturnsConversionsReport> {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const branchFilter = parseBranchFilter(raw);
    const { branchIds: _ignored, ...rest } = raw;
    void _ignored;
    const query = revenueReportQuerySchema.safeParse(rest);
    if (!query.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'report.view', branchFilter);
    return guarded(this.billing.returnsConversions(actorOf(req), access, query.data));
  }

  @Get('customer-debt')
  @RequirePermission('report.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCustomerDebtReport',
    summary: 'Customers with a positive current balance, largest debt first.',
    description:
      'Active orders minus net payments minus grant balance spent on them. asOf: end of that Vietnam day; default, today or later means now. Branch membership is always current. Needs customer.view within the branches of report.view; report.view own scope answers empty. Names are masked (never a phone number). Pages may shift while the ledger changes.',
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: { type: 'string', minLength: 1, maxLength: 200 },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: 'Page size (default 30).',
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
  })
  @ApiQuery({ name: 'asOf', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description: 'Comma-separated branch ids (or repeated); only narrows the scope.',
    schema: { type: 'string' },
  })
  @ApiOkResponse({ type: CustomerDebtReportDto })
  @ApiProblemResponse(
    400,
    `Unknown key, malformed cursor, limit or asOf (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing report.view or customer.view (PERMISSION_DENIED).')
  async getCustomerDebtReport(@Req() req: Request): Promise<CustomerDebtReport> {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const branchFilter = parseBranchFilter(raw);
    const { branchIds: _ignored, ...rest } = raw;
    void _ignored;
    const query = customerDebtReportQuerySchema.safeParse(rest);
    if (!query.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'report.view', branchFilter);
    return guarded(this.billing.customerDebt(actorOf(req), access, query.data));
  }
}
