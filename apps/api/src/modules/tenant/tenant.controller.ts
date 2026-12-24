// GET /api/tenant (any signed-in staff member) and GET /api/tenant/subscription (subscription.manage,
// owner-only by default; US-ADM-05). Read-only, no-store; the tenant is the principal's own.
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  BRANDING_ERROR_CODES,
  CONSENT_TEXT_VERSION_PATTERN,
  logoAssociateRequestSchema,
  LOGO_CONTENT_TYPES,
  type LogoUploadResponse,
  logoUploadRequestSchema,
  LOGIN_OTP_MODES,
  OTP_ERROR_CODES,
  TENANT_PROFILE_WARNINGS,
  tenantSettingsUpdateRequestSchema,
  type TenantProfileResponse,
  type TenantSubscriptionResponse,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { auditContextOf, guarded } from '../auth/me-sessions.controller.js';
import { BrandingService } from './branding.service.js';
import { TenantService } from './tenant.service.js';

// S3-12b (Q-28 (1a)): a version label of the consent text, never the text itself.
const CONSENT_TEXT_VERSION_DOC = {
  type: String,
  pattern: CONSENT_TEXT_VERSION_PATTERN.source,
  minLength: 1,
  maxLength: 40,
  description:
    'label of the consent text the spa uses; required before recording a clinical-data consent',
} as const;

class TenantSettingsDto {
  @ApiProperty({
    type: Boolean,
    description: 'lock-screen privacy; true hides sender and text from push payloads; default true',
  })
  pushPrivacy!: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: 5,
    maximum: 240,
    description: 'phút; null = tắt; mặc định 15 (Q-06, tạm)',
  })
  slaMinutes!: number | null;

  @ApiProperty({ enum: LOGIN_OTP_MODES })
  loginOtp!: 'off' | 'on';

  @ApiProperty({ type: String, nullable: true, pattern: '^#[0-9a-fA-F]{6}$' })
  brandColor!: string | null;

  @ApiProperty({ ...CONSENT_TEXT_VERSION_DOC, nullable: true })
  consentTextVersion!: string | null;
}

class LogoUploadRequestDto {
  @ApiProperty({ enum: LOGO_CONTENT_TYPES })
  contentType!: (typeof LOGO_CONTENT_TYPES)[number];
}

class LogoUploadDto implements LogoUploadResponse {
  @ApiProperty({ description: 'POST target (browser-reachable).' })
  url!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Form fields to send unchanged, before the `file` field (which comes last).',
  })
  fields!: Record<string, string>;

  @ApiProperty({ description: 'Server-chosen key; send it to POST /api/tenant/logo afterwards.' })
  key!: string;

  @ApiProperty({
    format: 'date-time',
    description: 'The slot expires after 5 minutes; 1 byte to 1 MiB.',
  })
  expiresAt!: string;
}

class LogoAssociateDto {
  @ApiProperty({ minLength: 1, maxLength: 200 })
  key!: string;
}

class TenantSettingsUpdateDto {
  @ApiProperty({ type: Boolean, required: false })
  pushPrivacy?: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    required: false,
    minimum: 5,
    maximum: 240,
    description: 'phút; null = tắt; mặc định 15 (Q-06, tạm)',
  })
  slaMinutes?: number | null;

  @ApiProperty({
    required: false,
    minLength: 1,
    maxLength: 120,
    description: 'Trimmed; no control or invisible characters; at least one visible character.',
  })
  name?: string;

  @ApiProperty({
    required: false,
    type: String,
    description:
      'Hex #rrggbb or a legacy name; stored as lowercase hex, darkened to 4.5:1 with white text (warning BRAND_COLOR_DARKENED).',
  })
  brandColor?: string;

  @ApiProperty({ required: false, enum: LOGIN_OTP_MODES })
  loginOtp?: 'off' | 'on';

  @ApiProperty({
    ...CONSENT_TEXT_VERSION_DOC,
    required: false,
    description: `${CONSENT_TEXT_VERSION_DOC.description}; can be changed, not cleared`,
  })
  consentTextVersion?: string;
}

class TenantProfileDto implements TenantProfileResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  name!: string;

  @ApiProperty({ minLength: 3, description: 'Immutable.' })
  slug!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Slug plus the configured tenant root domain; null when none is configured.',
  })
  defaultHostname!: string | null;

  @ApiProperty({ type: TenantSettingsDto, description: 'Known settings only.' })
  settings!: TenantSettingsDto;

  @ApiProperty({
    type: String,
    format: 'uri',
    nullable: true,
    description: 'Signed private URL of the logo, valid for 5 minutes; null when none.',
  })
  logoUrl!: string | null;

  @ApiProperty({ enum: TENANT_PROFILE_WARNINGS, isArray: true })
  warnings!: (typeof TENANT_PROFILE_WARNINGS)[number][];
}

class SubscriptionPlanDto {
  @ApiProperty()
  code!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ description: 'false: retired for new subscriptions; this one stays valid.' })
  active!: boolean;

  @ApiProperty({ type: [String] })
  features!: string[];
}

class TenantSubscriptionDto implements TenantSubscriptionResponse {
  @ApiProperty({ type: SubscriptionPlanDto })
  plan!: SubscriptionPlanDto;

  @ApiProperty({ minimum: 1 })
  branchQuota!: number;

  @ApiProperty({ minimum: 1 })
  userQuota!: number;

  @ApiProperty({
    minimum: 0,
    description: 'Non-archived branches, counted live; may exceed the quota (quota lowered later).',
  })
  usedBranches!: number;

  @ApiProperty({ minimum: 0, description: 'Non-disabled users (invited included), counted live.' })
  usedUsers!: number;

  @ApiProperty({ format: 'date-time' })
  startsAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  endsAt!: string | null;
}

/** Swagger classes of this controller, checked against the zod contracts by the tests. */
export const TENANT_MODELS = {
  TenantProfileDto,
  TenantSettingsDto,
  TenantSettingsUpdateDto,
  LogoUploadRequestDto,
  LogoUploadDto,
  LogoAssociateDto,
  TenantSubscriptionDto,
  SubscriptionPlanDto,
};

function tenantOf(req: Request): string {
  const principal = principalOf(req);
  if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return principal.tenantId;
}

@ApiTags('tenant')
@Controller('tenant')
export class TenantController {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(BrandingService) private readonly branding: BrandingService,
  ) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getTenant', summary: "The caller's own tenant profile." })
  @ApiOkResponse({ type: TenantProfileDto })
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  profile(@Req() req: Request): Promise<TenantProfileResponse> {
    return this.tenant.profile(tenantOf(req));
  }

  @Patch()
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateTenant',
    summary:
      'Change the display name, brand color, login OTP, lock-screen privacy, SLA threshold and/or consent text version (only the keys sent).',
  })
  @ApiBody({ type: TenantSettingsUpdateDto })
  @ApiOkResponse({ type: TenantProfileDto })
  @ApiProblemResponse(400, 'Unknown, invalid or empty body (BAD_REQUEST).')
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  @ApiProblemResponse(
    409,
    `Turning login OTP on while no channel can deliver (${OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE}); nothing in the request is applied.`,
  )
  update(@Req() req: Request, @Body() body: unknown): Promise<TenantProfileResponse> {
    const parsed = tenantSettingsUpdateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const principal = principalOf(req);
    if (principal === undefined) {
      throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    }
    return guarded(this.tenant.update(principal, parsed.data, auditContextOf(req)));
  }

  @Post('logo-upload')
  @HttpCode(200)
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createTenantLogoUpload',
    summary: 'A 5-minute presigned POST (png/jpeg/webp, up to 1 MiB) for one new logo key.',
  })
  @ApiBody({ type: LogoUploadRequestDto })
  @ApiOkResponse({ type: LogoUploadDto })
  @ApiProblemResponse(400, 'Invalid body (BAD_REQUEST).')
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  @ApiProblemResponse(503, 'Object storage not configured or unreachable (STORAGE_UNAVAILABLE).')
  logoUpload(@Req() req: Request, @Body() body: unknown): Promise<LogoUploadResponse> {
    const parsed = logoUploadRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return this.branding.createUpload(tenantOf(req), parsed.data);
  }

  @Post('logo')
  @HttpCode(200)
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'setTenantLogo',
    summary: 'Verify an uploaded object (size, image bytes) and make it the tenant logo.',
  })
  @ApiBody({ type: LogoAssociateDto })
  @ApiOkResponse({ type: TenantProfileDto })
  @ApiProblemResponse(
    400,
    `Invalid body, foreign key, not a png/jpeg/webp image or over 1 MiB (${BRANDING_ERROR_CODES.LOGO_INVALID}); the object is removed.`,
  )
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  @ApiProblemResponse(409, `No such upload (${BRANDING_ERROR_CODES.LOGO_NOT_UPLOADED}).`)
  @ApiProblemResponse(503, 'Object storage not configured or unreachable (STORAGE_UNAVAILABLE).')
  setLogo(@Req() req: Request, @Body() body: unknown): Promise<TenantProfileResponse> {
    const parsed = logoAssociateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const principal = principalOf(req);
    if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    return guarded(this.branding.associate(principal, parsed.data.key, auditContextOf(req)));
  }

  @Delete('logo')
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'removeTenantLogo',
    summary: 'Remove the logo (no-op without one).',
  })
  @ApiOkResponse({ type: TenantProfileDto })
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  removeLogo(@Req() req: Request): Promise<TenantProfileResponse> {
    const principal = principalOf(req);
    if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    return guarded(this.branding.remove(principal, auditContextOf(req)));
  }

  @Get('subscription')
  @RequirePermission('subscription.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getTenantSubscription',
    summary: "The tenant's current plan, quotas and usage (read only).",
  })
  @ApiOkResponse({ type: TenantSubscriptionDto })
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing subscription.manage (PERMISSION_DENIED).')
  @ApiProblemResponse(404, 'The tenant has no subscription (NOT_FOUND).')
  subscription(@Req() req: Request): Promise<TenantSubscriptionResponse> {
    return this.tenant.subscription(tenantOf(req));
  }
}
