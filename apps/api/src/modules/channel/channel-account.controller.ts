// S2-11, S15-03b (ADR 0003 M9): channel.connect; guard returns 403 before any read; a branch or
// account outside the caller's scope (its branch list), other tenant, missing, removed → 404.
// Branch-list edits need `all` (403 otherwise).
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
  Put,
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
  CHANNEL_ACCOUNT_BRANCHES_MAX,
  CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS,
  CHANNEL_KINDS,
  SESSION_STATES,
  MAX_ZALO_QR_IMAGE_CHARS,
  ZALO_QR_IMAGE_PATTERN,
  type ChannelAccount,
  type ChannelAccountList,
  type ChannelAccountCreateRequest,
  type ChannelAccountRescanRequest,
  type ChannelAccountQr,
  type ChannelBranchLinks,
  type ChannelBranchLinksUpdate,
  type ChannelBranchLinksUpdateRequest,
  channelAccountSchema,
  channelAccountListSchema,
  channelAccountListQuerySchema,
  channelAccountCreateRequestSchema,
  channelAccountRescanRequestSchema,
  channelAccountQrSchema,
  channelBranchLinksQuerySchema,
  channelBranchLinksSchema,
  channelBranchLinksUpdateRequestSchema,
  channelBranchLinksUpdateSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded, uuidParam } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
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
class ChannelBranchLinkDto {
  @ApiProperty({ format: 'uuid' })
  branchId!: string;
  @ApiProperty({ type: Boolean })
  isDefault!: boolean;
}
class ChannelAccountBranchLinksDto {
  @ApiProperty({ format: 'uuid' })
  channelAccountId!: string;
  @ApiProperty({ type: [ChannelBranchLinkDto], maxItems: CHANNEL_ACCOUNT_BRANCHES_MAX })
  branches!: ChannelBranchLinkDto[];
}
class ChannelBranchLinksDto implements ChannelBranchLinks {
  @ApiProperty({
    type: [ChannelAccountBranchLinksDto],
    maxItems: CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS,
  })
  items!: ChannelAccountBranchLinksDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  nextCursor!: string | null;
}
class ChannelBranchLinksUpdateRequestDto implements ChannelBranchLinksUpdateRequest {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    maxItems: CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS,
    uniqueItems: true,
  })
  channelAccountIds!: string[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  defaultChannelAccountId!: string | null;
}
class ChannelBranchLinksUpdateDto implements ChannelBranchLinksUpdate {
  @ApiProperty({ format: 'uuid' })
  branchId!: string;
  @ApiProperty({ type: [String], format: 'uuid', maxItems: CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS })
  channelAccountIds!: string[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  defaultChannelAccountId!: string | null;
}
export const CHANNEL_ACCOUNT_MODELS = {
  ChannelAccountDto,
  ChannelAccountListDto,
  ChannelAccountCreateDto,
  ChannelAccountRescanDto,
  ChannelAccountQrImageDto,
  ChannelAccountQrDto,
  ChannelBranchLinkDto,
  ChannelAccountBranchLinksDto,
  ChannelBranchLinksDto,
  ChannelBranchLinksUpdateRequestDto,
  ChannelBranchLinksUpdateDto,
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
    summary: "List the active channel accounts in the caller's channel.connect scope.",
  })
  @ApiOkResponse({ type: ChannelAccountListDto })
  @ApiProblemResponse(400, `Invalid query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  async list(@Req() req: Request, @Query() query: unknown): Promise<ChannelAccountList> {
    const parsed = channelAccountListQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return channelAccountListSchema.parse(
      await guarded(
        this.accounts.list(actorOf(req), scopeAccessOf(req, 'channel.connect'), {
          ...parsed.data,
          limit: String(parsed.data.limit),
        }),
      ),
    );
  }

  // Before the `:id` routes, so `branch-links` is never read as an account id.
  @Get('branch-links')
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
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
    operationId: 'listChannelBranchLinks',
    summary:
      "List the branch lists (ids, default flag) of the active accounts in the caller's channel.connect scope.",
  })
  @ApiOkResponse({ type: ChannelBranchLinksDto })
  @ApiProblemResponse(400, `Invalid query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  async branchLinks(@Req() req: Request, @Query() query: unknown): Promise<ChannelBranchLinks> {
    const parsed = channelBranchLinksQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return channelBranchLinksSchema.parse(
      await guarded(
        this.accounts.branchLinks(actorOf(req), scopeAccessOf(req, 'channel.connect'), {
          ...parsed.data,
          limit: String(parsed.data.limit),
        }),
      ),
    );
  }

  @Put('branch-links/:id')
  @HttpCode(200)
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateChannelBranchLinks',
    summary:
      'Replace the active Zalo accounts of a branch and its default (channel.connect chain-wide).',
  })
  @ApiBody({ type: ChannelBranchLinksUpdateRequestDto })
  @ApiOkResponse({ type: ChannelBranchLinksUpdateDto })
  @ApiProblemResponse(400, `Invalid id or body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect, or not chain-wide (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Branch or a listed account not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(
    409,
    `Branch archived (${BRANCH_ERROR_CODES.BRANCH_ARCHIVED}) or an account would lose its last branch (${CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_ACCOUNT_NEEDS_BRANCH}).`,
  )
  @ApiProblemResponse(
    422,
    `Default not among the listed accounts (${CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_DEFAULT_INVALID}).`,
  )
  async updateBranchLinks(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ChannelBranchLinksUpdate> {
    const access = scopeAccessOf(req, 'channel.connect');
    const branchId = uuidParam(id);
    const parsed = channelBranchLinksUpdateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return channelBranchLinksUpdateSchema.parse(
      await guarded(
        this.accounts.updateBranchLinks(
          actorOf(req),
          access,
          branchId,
          parsed.data,
          auditContextOf(req),
        ),
      ),
    );
  }

  @Post()
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'connectChannelAccount',
    summary: "Connect Zalo for a branch in the caller's channel.connect scope.",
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
      await guarded(
        this.accounts.connect(
          actorOf(req),
          scopeAccessOf(req, 'channel.connect'),
          parsed.data,
          auditContextOf(req),
        ),
      ),
    );
  }

  @Get(':id/qr')
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getChannelAccountQr',
    summary: "Read the expiring QR of an account linked to a branch in the caller's scope.",
  })
  @ApiOkResponse({ type: ChannelAccountQrDto })
  @ApiProblemResponse(400, `Invalid id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Account not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(503, `QR store unavailable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`)
  async qr(@Req() req: Request, @Param('id') id: string): Promise<ChannelAccountQr> {
    return channelAccountQrSchema.parse(
      await guarded(
        this.accounts.qr(actorOf(req), scopeAccessOf(req, 'channel.connect'), uuidParam(id)),
      ),
    );
  }

  @Post(':id/rescan')
  @HttpCode(200)
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'rescanChannelAccount',
    summary: "Request another QR of an account linked to a branch in the caller's scope.",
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
        this.accounts.rescan(
          actorOf(req),
          scopeAccessOf(req, 'channel.connect'),
          accountId,
          parsed.data,
          auditContextOf(req),
        ),
      ),
    );
  }

  @Post(':id/sync-messages')
  @HttpCode(200)
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'syncChannelAccountMessages',
    summary:
      "Ask the connected Zalo account's phone to sync its recent chats (the owner confirms on the phone).",
  })
  @ApiOkResponse({ type: ChannelAccountDto })
  @ApiProblemResponse(400, `Invalid id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing channel.connect (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Account not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(
    409,
    `The account is not connected (${CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_SYNC_NOT_CONNECTED}).`,
  )
  async syncMessages(@Req() req: Request, @Param('id') id: string): Promise<ChannelAccount> {
    return channelAccountSchema.parse(
      await guarded(
        this.accounts.syncMessages(
          actorOf(req),
          scopeAccessOf(req, 'channel.connect'),
          uuidParam(id),
          auditContextOf(req),
        ),
      ),
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('channel.connect')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'removeChannelAccount',
    summary:
      'Remove an account, keeping history (in scope; an account shared by several branches needs all).',
  })
  @ApiNoContentResponse()
  @ApiProblemResponse(400, `Invalid id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(
    403,
    'Missing channel.connect, or a shared account without the chain-wide scope (PERMISSION_DENIED).',
  )
  @ApiProblemResponse(404, `Account not visible (${API_ERROR_CODES.NOT_FOUND}).`)
  async remove(@Req() req: Request, @Param('id') id: string): Promise<void> {
    await guarded(
      this.accounts.remove(
        actorOf(req),
        scopeAccessOf(req, 'channel.connect'),
        uuidParam(id),
        auditContextOf(req),
      ),
    );
  }
}
