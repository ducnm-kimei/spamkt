// GET /api/tenant (any signed-in staff member) and GET /api/tenant/subscription (subscription.manage,
// owner-only by default; US-ADM-05). Read-only, no-store; the tenant is the principal's own.
import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import {
  AUTH_ERROR_CODES,
  LOGIN_OTP_MODES,
  type TenantProfileResponse,
  type TenantSubscriptionResponse,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { TenantService } from './tenant.service.js';

class TenantSettingsDto {
  @ApiProperty({ enum: LOGIN_OTP_MODES })
  loginOtp!: 'off' | 'on';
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
  constructor(@Inject(TenantService) private readonly tenant: TenantService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getTenant', summary: "The caller's own tenant profile." })
  @ApiOkResponse({ type: TenantProfileDto })
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  profile(@Req() req: Request): Promise<TenantProfileResponse> {
    return this.tenant.profile(tenantOf(req));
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
