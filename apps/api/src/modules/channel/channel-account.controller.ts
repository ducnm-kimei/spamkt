// S2-11: owner-only; guard returns 403 before any read; other tenant/missing/removed → 404.
// no-store everywhere (including errors via HTTP middleware); QR images are never logged.
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  BRANCH_ERROR_CODES,
  CHANNEL_ACCOUNT_ERROR_CODES,
  CHANNEL_ACCOUNT_DESIRED_STATES,
  CHANNEL_ACCOUNT_LIST_DEFAULT_LIMIT,
  CHANNEL_ACCOUNT_LIST_MAX_LIMIT,
  CHANNEL_KINDS,
  SESSION_STATES,
  MAX_ZALO_QR_IMAGE_CHARS,
  ZALO_QR_IMAGE_PATTERN,
  type ChannelAccount,
  type ChannelAccountList,
  type ChannelAccountCreateRequest,
  type ChannelAccountRescanRequest,
  type ChannelAccountQr,
  channelAccountSchema,
  channelAccountListSchema,
  channelAccountListQuerySchema,
  channelAccountCreateRequestSchema,
  channelAccountRescanRequestSchema,
  channelAccountQrSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded, uuidParam } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { auditContextOf } from '../auth/me-sessions.controller.js';
import { ChannelAccountService } from './channel-account.service.js';

class ChannelAccountDto implements ChannelAccount {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty({ format: 'uuid' })
  branchId!: string;
  @ApiProperty({ enum: [...CHANNEL_KINDS] })
  kind!: ChannelAccount['kind'];
  @ApiProperty({ enum: [...CHANNEL_ACCOUNT_DESIRED_STATES] })
  desiredState!: ChannelAccount['desiredState'];
  @ApiProperty({ enum: [...SESSION_STATES] })
  sessionState!: ChannelAccount['sessionState'];
  @ApiProperty({ type: String, nullable: true, pattern: '^[a-z0-9_]{1,64}$' })
  statusReason!: string | null;
  @ApiProperty({ format: 'date-time' })
  statusChangedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastConnectedAt!: string | null;
  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: 200 })
  displayName!: string | null;
  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}
class ChannelAccountListDto implements ChannelAccountList {
  @ApiProperty({ type: [ChannelAccountDto], maxItems: CHANNEL_ACCOUNT_LIST_MAX_LIMIT })
  items!: ChannelAccountDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  nextCursor!: string | null;
}
class ChannelAccountCreateDto implements ChannelAccountCreateRequest {
  @ApiProperty({ format: 'uuid' })
  branchId!: string;
}
class ChannelAccountRescanDto implements ChannelAccountRescanRequest {
  @ApiProperty({ type: Boolean, required: false })
  confirm?: boolean;
}
class ChannelAccountQrImageDto implements NonNullable<ChannelAccountQr['qr']> {
  @ApiProperty({ maxLength: MAX_ZALO_QR_IMAGE_CHARS, pattern: ZALO_QR_IMAGE_PATTERN.source })
  image!: string;
  @ApiProperty({ format: 'date-time' })
  expiresAt!: string;
}
class ChannelAccountQrDto implements ChannelAccountQr {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty({ enum: [...SESSION_STATES] })
  sessionState!: ChannelAccountQr['sessionState'];
  @ApiProperty({ type: String, nullable: true, pattern: '^[a-z0-9_]{1,64}$' })
  statusReason!: string | null;
  @ApiProperty({ type: ChannelAccountQrImageDto, nullable: true })
  qr!: ChannelAccountQrImageDto | null;
}
export const CHANNEL_ACCOUNT_MODELS = {
  ChannelAccountDto,
  ChannelAccountListDto,
  ChannelAccountCreateDto,
  ChannelAccountRescanDto,
  ChannelAccountQrImageDto,
  ChannelAccountQrDto,
};
function actorOf(req: Request) {
  const principal = principalOf(req);
  if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return { tenantId: principal.tenantId, userId: principal.userId };
}

@ApiTags('channel-accounts')
@Controller('channel-accounts')
export class ChannelAccountController {
  constructor(@Inject(ChannelAccountService) private readonly accounts: ChannelAccountService) {}

  @Get()
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'branchId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      type: 'integer',
      minimum: 1,
      maximum: CHANNEL_ACCOUNT_LIST_MAX_LIMIT,
      default: CHANNEL_ACCOUNT_LIST_DEFAULT_LIMIT,
    },
  })
  @ApiOperation({
    operationId: 'listChannelAccounts',
    summary: 'List active channel accounts (owner only).',
  })
  @ApiOkResponse({ type: ChannelAccountListDto })
  @ApiProblemResponse(400, `Invalid query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  async list(@Req() req: Request, @Query() query: unknown): Promise<ChannelAccountList> {
    const parsed = channelAccountListQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return channelAccountListSchema.parse(
      await guarded(
        this.accounts.list(actorOf(req), { ...parsed.data, limit: String(parsed.data.limit) }),
      ),
    );
  }

  @Post()
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'connectChannelAccount',
    summary: 'Connect Zalo for a branch (owner only).',
  })
  @ApiBody({ type: ChannelAccountCreateDto })
  @ApiCreatedResponse({ type: ChannelAccountDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Branch not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(
    409,
    `Limit reached (${CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_ACCOUNT_LIMIT}) or branch archived (${BRANCH_ERROR_CODES.BRANCH_ARCHIVED}).`,
  )
  async connect(@Req() req: Request, @Body() body: unknown): Promise<ChannelAccount> {
    const parsed = channelAccountCreateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return channelAccountSchema.parse(
      await guarded(this.accounts.connect(actorOf(req), parsed.data, auditContextOf(req))),
    );
  }

  @Get(':id/qr')
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getChannelAccountQr',
    summary: 'Read the expiring QR (owner only).',
  })
  @ApiOkResponse({ type: ChannelAccountQrDto })
  @ApiProblemResponse(400, `Invalid id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Account not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(503, `QR store unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`)
  async qr(@Req() req: Request, @Param('id') id: string): Promise<ChannelAccountQr> {
    return channelAccountQrSchema.parse(
      await guarded(this.accounts.qr(actorOf(req), uuidParam(id))),
    );
  }

  @Post(':id/rescan')
  @HttpCode(200)
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'rescanChannelAccount',
    summary: 'Request another QR (owner only).',
  })
  @ApiBody({ type: ChannelAccountRescanDto, required: false })
  @ApiOkResponse({ type: ChannelAccountDto })
  @ApiProblemResponse(400, `Invalid id or body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Account not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(
    409,
    `Connected account needs confirmation (${CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_RESCAN_CONFIRM_REQUIRED}).`,
  )
  async rescan(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ChannelAccount> {
    const accountId = uuidParam(id);
    const parsed = channelAccountRescanRequestSchema.safeParse(body === undefined ? {} : body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return channelAccountSchema.parse(
      await guarded(
        this.accounts.rescan(actorOf(req), accountId, parsed.data, auditContextOf(req)),
      ),
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'removeChannelAccount',
    summary: 'Remove an account, keeping history (owner only).',
  })
  @ApiNoContentResponse()
  @ApiProblemResponse(400, `Invalid id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Account not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  async remove(@Req() req: Request, @Param('id') id: string): Promise<void> {
    await guarded(this.accounts.remove(actorOf(req), uuidParam(id), auditContextOf(req)));
  }
}
