// S13-01b: staff routes for customer packages (create, read, edit, cancel). The guard gates the
// route permission; the service reloads permissions and scope in its transaction, checks the
// portal plan, parses the body and answers the scoped 404, 400, 409 and 422. Audit and masking stay
// in the service. Every route is no-store.
import { Controller, Get, Header, HttpCode, Inject, Param, Patch, Post, Req } from '@nestjs/common';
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
import { z } from 'zod';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { CustomerPackageConversionService } from './customer-package-conversion.service.js';
import { CustomerPackageService } from './customer-package.service.js';

const UUID = { format: 'uuid' } as const;
const C = shared.CUSTOMER_PACKAGE_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const NOT_FOUND = `Unknown, another customer's, out of scope, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const PORTAL_OFF = `The plan does not include the customer app (${shared.PORTAL_ERROR_CODES.PORTAL_DISABLED}).`;
const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const PID_PARAM = { name: 'pid', schema: { type: 'string', format: 'uuid' } } as const;
const UID_PARAM = { name: 'uid', schema: { type: 'string', format: 'uuid' } } as const;
const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const query = (name: string, schema: SchemaObject) => ({ name, required: false, schema });

export class CustomerPackageItemDto implements shared.CustomerPackageItem {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) serviceId!: string;
  @ApiProperty() serviceName!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    nullable: true,
    description: 'Null: a line of a time package (no session cap).',
  })
  sessionsIncluded!: number | null;
  @ApiProperty({ type: 'integer', minimum: 0 }) used!: number;
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) remaining!: number | null;
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) priceVnd!: number | null;
}

export class CustomerPackageDto implements shared.CustomerPackage {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ description: 'Raw title stored; phones masked in the answer.' }) title!: string;
  @ApiProperty({ enum: [...shared.PACKAGE_KINDS] }) kind!: shared.PackageKind;
  @ApiProperty({ type: 'integer', minimum: 1, nullable: true }) validDays!: number | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) branchId!: string | null;
  @ApiProperty({ type: String, nullable: true }) branchName!: string | null;
  @ApiProperty({ type: String, format: 'date', nullable: true }) expiresOn!: string | null;
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) referencePriceVnd!: number | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Raw note stored; phones masked in the answer.',
  })
  internalNote!: string | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_PACKAGE_STATUSES] })
  status!: shared.CustomerPackage['status'];
  @ApiProperty({ enum: [...shared.CUSTOMER_PACKAGE_DISPLAY_STATUSES] })
  displayStatus!: shared.CustomerPackage['displayStatus'];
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
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) totalSessions!: number | null;
  @ApiProperty({ type: 'integer', minimum: 0 }) usedSessions!: number;
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) remainingSessions!: number | null;
  @ApiProperty() nearEmpty!: boolean;
  @ApiProperty({ type: [CustomerPackageItemDto] }) items!: CustomerPackageItemDto[];
}

export class CustomerPackageItemInputDto {
  @ApiProperty(UUID) serviceId!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    maximum: shared.PACKAGE_SESSIONS_MAX,
    nullable: true,
    description: 'Null only on a line of a time package.',
  })
  sessionsIncluded!: number | null;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_UNIT_PRICE_VND,
    required: false,
    description: 'Only for package-sales of a custom package; refused elsewhere.',
  })
  priceVnd?: number;
}

export class CreateCustomerPackageBodyDto {
  @ApiProperty({
    minLength: 1,
    maxLength: 120,
    required: false,
    description: 'Trimmed; 1-120 characters. Required without catalogPackageId.',
  })
  title?: string;
  @ApiProperty({
    ...UUID,
    type: String,
    required: false,
    description: 'Template copied as a snapshot (else 404).',
  })
  catalogPackageId?: string;
  @ApiProperty({
    enum: [...shared.PACKAGE_KINDS],
    required: false,
    description: 'Custom package only (default sessions); refused with catalogPackageId.',
  })
  kind?: shared.PackageKind;
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    maximum: shared.PACKAGE_VALID_DAYS_MAX,
    required: false,
    nullable: true,
    description:
      'Custom package only; refused with catalogPackageId. Required for kind time. Without expiresOn the package expires this many days after the sale date in Asia/Ho_Chi_Minh.',
  })
  validDays?: number | null;
  @ApiProperty({ ...UUID, type: String, required: false, nullable: true })
  branchId?: string | null;
  @ApiProperty({
    type: String,
    format: 'date',
    required: false,
    nullable: true,
    description: 'Not before today in Asia/Ho_Chi_Minh. Must be empty for a time package.',
  })
  expiresOn?: string | null;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_PAYMENT_VND,
    required: false,
    nullable: true,
  })
  referencePriceVnd?: number | null;
  @ApiProperty({ type: String, maxLength: 500, required: false, nullable: true })
  internalNote?: string | null;
  @ApiProperty({
    type: [CustomerPackageItemInputDto],
    minItems: 1,
    required: false,
    maxItems: shared.CUSTOM_PACKAGE_ITEMS_MAX,
    description: `One line per service; no duplicate service. Required without catalogPackageId; with it, at most ${shared.PACKAGE_ITEMS_MAX} lines of the same services as the template (own sessions win).`,
  })
  items?: CustomerPackageItemInputDto[];
}

export class UpdateCustomerPackageBodyDto {
  @ApiProperty({ type: 'integer', minimum: 1, description: 'The version being edited.' })
  version!: number;
  @ApiProperty({ minLength: 1, maxLength: 120, required: false }) title?: string;
  @ApiProperty({ ...UUID, type: String, required: false, nullable: true })
  branchId?: string | null;
  @ApiProperty({
    type: String,
    format: 'date',
    required: false,
    nullable: true,
    description: 'A time package refuses a change.',
  })
  expiresOn?: string | null;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_PAYMENT_VND,
    required: false,
    nullable: true,
  })
  referencePriceVnd?: number | null;
  @ApiProperty({ type: String, maxLength: 500, required: false, nullable: true })
  internalNote?: string | null;
  @ApiProperty({
    type: [CustomerPackageItemInputDto],
    required: false,
    minItems: 1,
    maxItems: shared.CUSTOM_PACKAGE_ITEMS_MAX,
    description: `Replaces the lines (at most ${shared.PACKAGE_ITEMS_MAX} for a template package); refused once any session was used or reversed, or when the lines are priced.`,
  })
  items?: CustomerPackageItemInputDto[];
}

export class CancelCustomerPackageBodyDto {
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters.',
  })
  reason!: string;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'The version being cancelled.' })
  version!: number;
}

export class CustomerPackageListDto implements shared.CustomerPackageList {
  @ApiProperty({ type: [CustomerPackageDto], maxItems: shared.CUSTOMER_PACKAGE_PAGE_MAX })
  items!: CustomerPackageDto[];
  @ApiProperty({ type: String, nullable: true, maxLength: 200 })
  nextCursor!: string | null;
}

export class CustomerPackageUsageDto implements shared.CustomerPackageUsage {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) itemId!: string;
  @ApiProperty() serviceName!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_PACKAGE_USAGE_KINDS] })
  kind!: shared.CustomerPackageUsage['kind'];
  @ApiProperty({
    type: 'integer',
    nullable: true,
    minimum: 0,
    maximum: shared.PACKAGE_SESSIONS_MAX,
    description:
      "Sessions forfeited by an 'expiry' row, converted by a 'conversion' row or given back by a 'conversion_reversal' row; null on every other kind.",
  })
  sessions!: number | null;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    minimum: 0,
    description:
      "Balance granted by a 'conversion' row, 0 when it granted none; null on every other kind.",
  })
  balanceVnd!: number | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) appointmentId!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) reversesUsageId!: string | null;
  @ApiProperty({ description: 'A reversal row gives this session back.' }) reversed!: boolean;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Raw reason stored; phones masked in the answer.',
  })
  reason!: string | null;
  @ApiProperty({ ...UUID, type: String, nullable: true }) actorUserId!: string | null;
  @ApiProperty({ type: String, nullable: true }) actorName!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

export class CustomerPackageUsageListDto implements shared.CustomerPackageUsageList {
  @ApiProperty({ type: [CustomerPackageUsageDto], maxItems: shared.CUSTOMER_PACKAGE_PAGE_MAX })
  items!: CustomerPackageUsageDto[];
  @ApiProperty({ type: String, nullable: true, maxLength: 200 })
  nextCursor!: string | null;
}

export class UseCustomerPackageBodyDto {
  @ApiProperty({ ...UUID, description: 'A line of this package.' }) itemId!: string;
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters.',
  })
  reason!: string;
}

export class ReverseCustomerPackageUsageBodyDto {
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters.',
  })
  reason!: string;
}

export class ConvertCustomerPackageBodyDto implements shared.ConvertCustomerPackageBody {
  @ApiProperty({ ...UUID, description: 'The branch that grants the balance.' }) branchId!: string;
  @ApiProperty({ ...UUID, description: 'A line of this package.' }) itemId!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.PACKAGE_SESSIONS_MAX })
  sessions!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: shared.MAX_UNIT_PRICE_VND,
    description: `Typed by the spa; sessions x value is at most ${shared.MAX_PAYMENT_VND}. 0 takes the sessions without granting balance.`,
  })
  valuePerSessionVnd!: number;
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters.',
  })
  reason!: string;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'The version being converted.' })
  version!: number;
}

export class ReverseCustomerPackageConversionBodyDto
  implements shared.ReverseCustomerPackageConversionBody
{
  @ApiProperty({
    minLength: 1,
    maxLength: shared.BILLING_REASON_MAX,
    description: 'Trimmed; 1-300 characters.',
  })
  reason!: string;
}

export const CUSTOMER_PACKAGE_MODELS = {
  CustomerPackageItemDto,
  CustomerPackageDto,
  CustomerPackageListDto,
  CustomerPackageUsageDto,
  CustomerPackageUsageListDto,
  UseCustomerPackageBodyDto,
  ReverseCustomerPackageUsageBodyDto,
  ConvertCustomerPackageBodyDto,
  ReverseCustomerPackageConversionBodyDto,
  CustomerPackageItemInputDto,
  CreateCustomerPackageBodyDto,
  UpdateCustomerPackageBodyDto,
  CancelCustomerPackageBodyDto,
};

@ApiTags('customers')
@Controller('customers')
export class CustomerPackageController {
  constructor(
    @Inject(CustomerPackageService) private readonly packages: CustomerPackageService,
    @Inject(CustomerPackageConversionService)
    private readonly conversions: CustomerPackageConversionService,
  ) {}

  @Post(':id/packages')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.package')
  @ApiOperation({
    operationId: 'createCustomerPackage',
    description:
      'Creates a multi-service package (1-5 lines) for the customer; a merged id is followed one step; not idempotent.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: CreateCustomerPackageBodyDto })
  @ApiCreatedResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(
    400,
    `${BAD} Also 0 or too many lines, a line price, a duplicate service, sessions outside 1..${shared.PACKAGE_SESSIONS_MAX}, an expiry before today, neither a template nor title and items, or lines whose services differ from the template's.`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    `Missing customer.package or customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`,
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(422, `${C.BRANCH_UNAVAILABLE}, ${C.PACKAGE_SERVICE_UNAVAILABLE}`)
  async create(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.package');
    return guarded(
      this.packages.create(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Get(':id/packages/:pid')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'getCustomerPackage',
    description:
      'One package with per-line used and remaining sessions; needs customer coverage only, not the package branch; a merged id is followed one step.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiOkResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, `Missing customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`)
  @ApiProblemResponse(404, NOT_FOUND)
  async read(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
  ): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.packages.read(actorOf(req), id, pid));
  }

  @Patch(':id/packages/:pid')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.package')
  @ApiOperation({
    operationId: 'updateCustomerPackage',
    description:
      'Edits the package at the given version; only changed fields count (nothing changed: no write, audit or version bump). Replacing the lines is refused once a session was used or reversed.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiBody({ type: UpdateCustomerPackageBodyDto })
  @ApiOkResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(400, `${BAD} Also nothing to change or an expiry before today.`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    `Missing customer.package or customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`,
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${C.PACKAGE_NOT_ACTIVE}, ${C.VERSION_CONFLICT}, ${C.PACKAGE_IN_USE}, ${C.PACKAGE_PRICED}`,
  )
  @ApiProblemResponse(422, `${C.BRANCH_UNAVAILABLE}, ${C.PACKAGE_SERVICE_UNAVAILABLE}`)
  async update(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
  ): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.package');
    return guarded(
      this.packages.update(actorOf(req), id, pid, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/packages/:pid/cancel')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.package')
  @ApiOperation({
    operationId: 'cancelCustomerPackage',
    description:
      'Cancels a package with a reason (stored raw, returned with phones masked); a cancelled package answers 409 PACKAGE_NOT_ACTIVE.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiBody({ type: CancelCustomerPackageBodyDto })
  @ApiOkResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    `Missing customer.package or customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`,
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, `${C.PACKAGE_NOT_ACTIVE}, ${C.VERSION_CONFLICT}`)
  async cancel(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
  ): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.package');
    return guarded(
      this.packages.cancel(actorOf(req), id, pid, req.body as unknown, auditContextOf(req)),
    );
  }

  @Get(':id/packages')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'listCustomerPackages',
    description:
      'Packages of the customer, newest first, cancelled included, at most 50 per page; needs customer coverage only; a merged id is followed one step.',
  })
  @ApiParam(ID_PARAM)
  @ApiQuery(query('cursor', { type: 'string', maxLength: 200 }))
  @ApiQuery(
    query('limit', {
      type: 'integer',
      minimum: 1,
      maximum: shared.CUSTOMER_PACKAGE_PAGE_MAX,
      default: shared.CUSTOMER_PACKAGE_PAGE_DEFAULT,
    }),
  )
  @ApiOkResponse({ type: CustomerPackageListDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, `Missing customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`)
  @ApiProblemResponse(404, NOT_FOUND)
  async listCustomerPackages(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.CustomerPackageList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.packages.list(actorOf(req), id, req.query));
  }

  @Get(':id/packages/:pid/usages')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'listCustomerPackageUsages',
    description:
      'Uses and reversals of one package, newest first, at most 50 per page. Reasons keep phones masked in text.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiQuery(query('cursor', { type: 'string', maxLength: 200 }))
  @ApiQuery(
    query('limit', {
      type: 'integer',
      minimum: 1,
      maximum: shared.CUSTOMER_PACKAGE_PAGE_MAX,
      default: shared.CUSTOMER_PACKAGE_PAGE_DEFAULT,
    }),
  )
  @ApiOkResponse({ type: CustomerPackageUsageListDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, `Missing customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`)
  @ApiProblemResponse(404, NOT_FOUND)
  async listCustomerPackageUsages(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
  ): Promise<shared.CustomerPackageUsageList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.packages.listUsages(actorOf(req), id, pid, req.query));
  }

  @Post(':id/packages/:pid/usages')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.package')
  @ApiOperation({
    operationId: 'useCustomerPackageSession',
    description:
      'Takes one session of a line by hand, with a reason (stored raw, returned with phones masked); the last session completes the package; not idempotent.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiBody({ type: UseCustomerPackageBodyDto })
  @ApiCreatedResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    `Missing customer.package or customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`,
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, `${C.PACKAGE_NOT_ACTIVE}, ${C.PACKAGE_EXHAUSTED}`)
  async useCustomerPackageSession(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
  ): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.package');
    return guarded(
      this.packages.use(actorOf(req), id, pid, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/packages/:pid/usages/:uid/reverse')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.package')
  @ApiOperation({
    operationId: 'reverseCustomerPackageUsage',
    description:
      'Gives back the session of one use with a reversal row and a reason; a reversal itself cannot be reversed; allowed on a completed package and on an overdue one not yet closed, 409 PACKAGE_NOT_ACTIVE once the status is expired or cancelled.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiParam(UID_PARAM)
  @ApiBody({ type: ReverseCustomerPackageUsageBodyDto })
  @ApiCreatedResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    `Missing customer.package or customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`,
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${C.PACKAGE_NOT_ACTIVE}, ${C.PACKAGE_USAGE_NOT_REVERSIBLE}, ${C.PACKAGE_USAGE_ALREADY_REVERSED}`,
  )
  async reverseCustomerPackageUsage(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
    @Param('uid') uid: string,
  ): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.package');
    return guarded(
      this.packages.reverse(actorOf(req), id, pid, uid, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/packages/:pid/convert')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.refund')
  @ApiOperation({
    operationId: 'convertCustomerPackageSessions',
    description: `Turns remaining sessions of one line into granted balance, at a value per session the spa types. The package must belong to an active order that is fully paid (else 409 ${C.PACKAGE_ORDER_UNPAID}, also for a value of 0). Sessions kept for an open appointment that chose this line, or owed to a completed one, cannot be converted (409 ${C.PACKAGE_SESSIONS_INSUFFICIENT}). Granted balance never expires here and is never paid out in cash. The version makes a repeat answer 409 ${C.VERSION_CONFLICT}.`,
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiBody({ type: ConvertCustomerPackageBodyDto })
  @ApiCreatedResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    `Missing customer.refund or customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`,
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${C.VERSION_CONFLICT}, ${C.PACKAGE_NOT_ACTIVE}, ${C.PACKAGE_NOT_CONVERTIBLE}, ${C.PACKAGE_SESSIONS_INSUFFICIENT}, ${C.PACKAGE_ORDER_UNPAID}`,
  )
  @ApiProblemResponse(422, C.BRANCH_UNAVAILABLE)
  async convertCustomerPackageSessions(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
  ): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.refund');
    return guarded(
      this.conversions.convert(actorOf(req), id, pid, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/packages/:pid/conversions/:uid/reverse')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.refund')
  @ApiOperation({
    operationId: 'reverseCustomerPackageConversion',
    description: `Undoes one conversion, once: every session goes back to the line and the granted balance is voided. Only while none of that balance is spent (else 409 ${C.PACKAGE_CONVERSION_BALANCE_USED}) and the package is not cancelled or past its last day.`,
  })
  @ApiParam(ID_PARAM)
  @ApiParam(PID_PARAM)
  @ApiParam(UID_PARAM)
  @ApiBody({ type: ReverseCustomerPackageConversionBodyDto })
  @ApiCreatedResponse({ type: CustomerPackageDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    `Missing customer.refund or customer.view (PERMISSION_DENIED), or ${PORTAL_OFF}`,
  )
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${C.PACKAGE_NOT_ACTIVE}, ${C.PACKAGE_USAGE_NOT_REVERSIBLE}, ${C.PACKAGE_USAGE_ALREADY_REVERSED}, ${C.PACKAGE_CONVERSION_BALANCE_USED}`,
  )
  async reverseCustomerPackageConversion(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('pid') pid: string,
    @Param('uid') uid: string,
  ): Promise<shared.CustomerPackage> {
    scopeAccessOf(req, 'customer.refund');
    return guarded(
      this.conversions.reverse(
        actorOf(req),
        id,
        pid,
        uid,
        req.body as unknown,
        auditContextOf(req),
      ),
    );
  }
}

/** S25-07: the catalogue templates a package can be created from. */
@ApiTags('customers')
@Controller('customer-package-templates')
export class CustomerPackageTemplatesController {
  constructor(@Inject(CustomerPackageService) private readonly packages: CustomerPackageService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.package')
  @ApiOperation({
    operationId: 'listCustomerPackageTemplates',
    description:
      'Active catalogue packages whose services are all active (name, reference price, lines); up to 300, in catalogue order. Needs customer.package and a plan with the customer app.',
  })
  @ApiOkResponse({ schema: schema(shared.customerPackageTemplateListSchema) })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, `Missing customer.package (PERMISSION_DENIED), or ${PORTAL_OFF}`)
  async listCustomerPackageTemplates(
    @Req() req: Request,
  ): Promise<shared.CustomerPackageTemplateList> {
    scopeAccessOf(req, 'customer.package');
    return guarded(this.packages.listTemplates(actorOf(req)));
  }
}
