// S32-04 P2; permissions.md §7.12. booking.settings (scope `all` re-read in the service).
// S32-06: GET /voucher-options is the seller's read (customer.order, any scope).
import {
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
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
import { VouchersService } from './vouchers.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const C = shared.VOUCHER_ERROR_CODES;
const uuidParam = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const MISSING = `Missing, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const ARCHIVED = `The voucher is archived (${C.VOUCHER_ARCHIVED}).`;
const STALE = `Stale version (${C.VERSION_CONFLICT}).`;

@ApiTags('vouchers')
@RequirePermission('booking.settings')
@Controller('vouchers')
export class VouchersController {
  constructor(@Inject(VouchersService) private readonly vouchers: VouchersService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listVouchers', summary: 'Active first, then archived.' })
  @ApiQuery({ name: 'includeArchived', required: false, enum: ['true', 'false'] })
  @ApiOkResponse({ schema: schema(shared.voucherListSchema) })
  @ApiProblemResponse(
    400,
    `includeArchived not true/false (${shared.API_ERROR_CODES.BAD_REQUEST}).`,
  )
  list(@Req() req: Request, @Query('includeArchived') includeArchived: unknown) {
    return guarded(this.vouchers.list(actorOf(req), includeArchived));
  }
  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createVoucher' })
  @ApiBody({ schema: schema(shared.voucherCreateSchema) })
  @ApiCreatedResponse({ schema: schema(shared.voucherSchema) })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(
    409,
    `${shared.VOUCHER_MAX} active vouchers (${C.VOUCHER_LIMIT_REACHED}), or the name is taken (${C.VOUCHER_NAME_TAKEN}).`,
  )
  create(@Req() req: Request) {
    return guarded(this.vouchers.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateVoucher', summary: 'Edit, archive or restore.' })
  @ApiParam(uuidParam)
  @ApiBody({ schema: schema(shared.voucherUpdateSchema) })
  @ApiOkResponse({ schema: schema(shared.voucherSchema) })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `${STALE} ${ARCHIVED} Restore: ${C.VOUCHER_LIMIT_REACHED} or ${C.VOUCHER_NAME_TAKEN}.`,
  )
  update(@Req() req: Request, @Param('id') id: string) {
    return guarded(
      this.vouchers.update(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }
}

@ApiTags('vouchers')
@Controller('voucher-options')
export class VoucherOptionsController {
  constructor(@Inject(VouchersService) private readonly vouchers: VouchersService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.order')
  @ApiOperation({
    operationId: 'listVoucherOptions',
    summary: 'Active vouchers to sell, in catalogue order.',
  })
  @ApiOkResponse({ schema: schema(shared.voucherOptionListSchema) })
  @ApiProblemResponse(403, 'Missing customer.order (PERMISSION_DENIED).')
  list(@Req() req: Request) {
    scopeAccessOf(req, 'customer.order');
    return guarded(this.vouchers.listOptions(actorOf(req)));
  }
}
