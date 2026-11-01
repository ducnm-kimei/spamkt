// Super Admin tenant management API (S1-16l; US-ADM-02…06; CLAUDE.md invariants 1 (exception 3), 2,
// 7 and 8). /api/platform/tenants*, served only on the raw PLATFORM_HOST by AuthGuard + PlatformGuard
// (404 elsewhere) behind SameOriginGuard; every route is @Platform(). The admin comes only from the
// verified platform session and the IP from req.ip (TRUST_PROXY), never from a body; the tenant only
// from the path. A request names no status, key, counter or token (strict zod). A tenant or domain
// that does not exist is 404; a refused change is a stable business code. The two routes that
// return a one-time link (create, owner-activation-link) answer Cache-Control: no-store, and the
// link origin is validated BEFORE anything is written so a bad origin never loses a link.
import {
  Body,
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
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type CredentialLinkResponse,
  credentialLinkResponseSchema,
  emptyBodyRequestSchema,
  PLATFORM_TENANT_ERROR_CODES,
  type PlatformTenantCreateResponse,
  platformTenantCreateRequestSchema,
  platformTenantListQuerySchema,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  TENANT_SEARCH_MAX_LENGTH,
  QUOTA_WARNINGS,
  subscriptionChangeRequestSchema,
  SUSPEND_REASONS,
  tenantDomainRequestSchema,
  tenantSuspendRequestSchema,
  TENANT_STATUSES,
  type PlatformPlanListResponse,
  PLATFORM_PLAN_LIST_MAX,
  type PlatformTenantDetail,
  type PlatformTenantListResponse,
  type SubscriptionChangeResponse,
  type TenantDomain,
} from '@spamkt/shared';
import type { Request } from 'express';
import { type ApiConfig, InjectApiConfig } from '../../../platform/config/config.module.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { requestIdOf } from '../../../platform/logger/http-logging.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { normalizeHost } from '../../../platform/tenant/host.js';
import {
  CredentialLinkResponseDto,
  CREDENTIAL_LINK_PATHS,
} from '../../auth/credential-link.http.js';
import { guarded, uuidParam } from '../../auth/me-sessions.controller.js';
import { Platform } from '../auth/platform.decorator.js';
import { platformPrincipalOf } from '../auth/platform.guard.js';
import { type AdminContext, PlatformTenantsService } from './tenants.service.js';

const P = PLATFORM_TENANT_ERROR_CODES;

class PlatformSubscriptionDto {
  @ApiProperty({ format: 'uuid' }) planId!: string;
  @ApiProperty({ maxLength: 40 }) planCode!: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) branchQuota!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) userQuota!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) usedBranches!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) usedUsers!: number;
}

class PlatformDomainDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ maxLength: 253 }) hostname!: string;
  @ApiProperty() isDefault!: boolean;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

class PlatformTenantSummaryDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ maxLength: 64 }) slug!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ enum: TENANT_STATUSES }) status!: 'active' | 'suspended';
  @ApiProperty({ type: String, nullable: true, description: '<slug>.<root domain>.' })
  defaultHostname!: string | null;
  @ApiProperty({ type: PlatformSubscriptionDto, nullable: true })
  subscription!: PlatformSubscriptionDto | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

class PlatformTenantListDto implements PlatformTenantListResponse {
  @ApiProperty({ type: [PlatformTenantSummaryDto], maxItems: PAGE_LIMIT_MAX })
  items!: PlatformTenantSummaryDto[];
  @ApiProperty({ type: String, nullable: true, description: 'Next `cursor` (a tenant id).' })
  nextCursor!: string | null;
}

class PlatformTenantDetailDto extends PlatformTenantSummaryDto implements PlatformTenantDetail {
  @ApiProperty({ type: [PlatformDomainDto], maxItems: 100 }) domains!: PlatformDomainDto[];
  @ApiProperty({ enum: QUOTA_WARNINGS, isArray: true, maxItems: 2 })
  warnings!: (typeof QUOTA_WARNINGS)[number][];
}

class PlatformTenantOwnerDto {
  @ApiProperty() fullName!: string;
  @ApiPropertyOptional() email?: string;
  @ApiPropertyOptional({ description: 'E.164.' }) phone?: string;
}

class PlatformTenantCreateRequestDto {
  @ApiProperty({ pattern: '^[a-z0-9](-?[a-z0-9]){2,39}$', maxLength: 40 }) slug!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ format: 'uuid' }) planId!: string;
  @ApiPropertyOptional({ type: 'integer', minimum: 1 }) branchQuota?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1 }) userQuota?: number;
  @ApiProperty() firstBranchName!: string;
  @ApiProperty({ type: PlatformTenantOwnerDto, description: 'At least an email or a phone.' })
  owner!: PlatformTenantOwnerDto;
}

class PlatformTenantCreateResponseDto implements PlatformTenantCreateResponse {
  @ApiProperty({ type: PlatformTenantDetailDto }) tenant!: PlatformTenantDetailDto;
  @ApiProperty({
    type: CredentialLinkResponseDto,
    description: 'The owner activation link: shown once, never retrievable again.',
  })
  ownerActivation!: CredentialLinkResponseDto;
}

class PlatformTenantSuspendRequestDto {
  @ApiProperty({ enum: SUSPEND_REASONS, description: 'A closed reason; not stored (Q-19).' })
  reason!: (typeof SUSPEND_REASONS)[number];
}

class PlatformSubscriptionChangeRequestDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'A new plan alone takes the plan quotas.' })
  planId?: string;
  @ApiPropertyOptional({ type: 'integer', minimum: 1 }) branchQuota?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1 }) userQuota?: number;
}

class PlatformSubscriptionChangeResponseDto implements SubscriptionChangeResponse {
  @ApiProperty({ type: PlatformSubscriptionDto }) subscription!: PlatformSubscriptionDto;
  @ApiProperty({ enum: QUOTA_WARNINGS, isArray: true, maxItems: 2 })
  warnings!: (typeof QUOTA_WARNINGS)[number][];
}

class PlatformDomainRequestDto {
  @ApiProperty({ maxLength: 253, description: 'Lower-case ASCII hostname (punycode for IDN).' })
  hostname!: string;
}

class PlatformPlanDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ maxLength: 40 }) code!: string;
  @ApiProperty() name!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    description: 'Default branch quota of a new subscription.',
  })
  branchQuota!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    description: 'Default user quota of a new subscription.',
  })
  userQuota!: number;
  @ApiProperty({ type: String, nullable: true, description: 'Display only, no billing.' })
  priceNote!: string | null;
  @ApiProperty({ enum: [true] }) active!: true;
}

class PlatformPlanListDto implements PlatformPlanListResponse {
  @ApiProperty({ type: [PlatformPlanDto], maxItems: PLATFORM_PLAN_LIST_MAX })
  items!: PlatformPlanDto[];
}

/** Swagger classes of this controller (component names checked by the OpenAPI tests). */
export const PLATFORM_TENANT_MODELS = {
  PlatformPlanDto,
  PlatformPlanListDto,
  PlatformSubscriptionDto,
  PlatformDomainDto,
  PlatformTenantSummaryDto,
  PlatformTenantListDto,
  PlatformTenantDetailDto,
  PlatformTenantOwnerDto,
  PlatformTenantCreateRequestDto,
  PlatformTenantCreateResponseDto,
  PlatformTenantSuspendRequestDto,
  PlatformSubscriptionChangeRequestDto,
  PlatformSubscriptionChangeResponseDto,
  PlatformDomainRequestDto,
};

const bad = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);

@ApiTags('platform-tenants')
@Controller('platform/tenants')
@Platform()
export class PlatformTenantsController {
  constructor(
    @Inject(PlatformTenantsService) private readonly tenants: PlatformTenantsService,
    @InjectApiConfig() private readonly config: ApiConfig,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: PAGE_LIMIT_MAX, default: PAGE_LIMIT_DEFAULT },
  })
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: [...TENANT_STATUSES] },
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: `Name or slug contains this text (at most ${TENANT_SEARCH_MAX_LENGTH} characters).`,
    schema: { type: 'string', maxLength: TENANT_SEARCH_MAX_LENGTH },
  })
  @ApiOperation({
    operationId: 'platformListTenants',
    summary:
      'Tenants, newest first; filter by status, search name or slug (directory fields only).',
  })
  @ApiOkResponse({ type: PlatformTenantListDto })
  @ApiProblemResponse(400, `Malformed query or cursor (${API_ERROR_CODES.BAD_REQUEST}).`)
  list(@Query() query: unknown): Promise<PlatformTenantListResponse> {
    const parsed = platformTenantListQuerySchema.safeParse(query);
    if (!parsed.success) throw bad();
    return guarded(this.tenants.list(parsed.data));
  }

  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformCreateTenant',
    summary:
      'Create a tenant with its first branch and invited owner; returns the owner link once.',
  })
  @ApiBody({ type: PlatformTenantCreateRequestDto })
  @ApiCreatedResponse({ type: PlatformTenantCreateResponseDto })
  @ApiProblemResponse(
    400,
    `Malformed body (${API_ERROR_CODES.BAD_REQUEST}, ${P.PROVISION_ARGUMENT_INVALID}).`,
  )
  @ApiProblemResponse(
    409,
    `Slug or hostname taken (${P.PROVISION_TENANT_EXISTS}, ${P.PROVISION_DOMAIN_TAKEN}).`,
  )
  @ApiProblemResponse(
    422,
    `Reserved slug or unknown plan (${P.PROVISION_SLUG_RESERVED}, ${P.PROVISION_PLAN_UNKNOWN}).`,
  )
  @ApiProblemResponse(503, `Link origin unusable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`)
  async create(@Req() req: Request, @Body() body: unknown): Promise<PlatformTenantCreateResponse> {
    const parsed = platformTenantCreateRequestSchema.safeParse(body);
    if (!parsed.success) throw bad();
    const admin = this.#admin(req);
    // The REAL host of the tenant about to exist, checked before anything is written: an unusable
    // origin is a 503 and no tenant is created (its one-time link could never be shown).
    const root = this.config.tenantRootDomain;
    if (root === undefined) throw unavailable();
    const link = this.#linkBuilder(req, `${parsed.data.slug}.${root}`);
    const created = await guarded(this.tenants.create(parsed.data, admin));
    return {
      tenant: created.tenant,
      ownerActivation: link(created.domain, created.activation.token, created.activation.expiresAt),
    };
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'platformGetTenant', summary: 'Directory detail of one tenant.' })
  @ApiOkResponse({ type: PlatformTenantDetailDto })
  @ApiProblemResponse(400, `Malformed id or body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown tenant (${API_ERROR_CODES.NOT_FOUND}).`)
  get(@Param('id') id: string): Promise<PlatformTenantDetail> {
    return guarded(this.tenants.get(uuidParam(id)));
  }

  @Post(':id/suspend')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformSuspendTenant',
    summary: 'Suspend a tenant: staff cannot log in, sessions end; data and Zalo listeners stay.',
  })
  @ApiBody({ type: PlatformTenantSuspendRequestDto })
  @ApiOkResponse({ type: PlatformTenantDetailDto })
  @ApiProblemResponse(400, `Malformed id or body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown tenant (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(409, `Already suspended (${P.TENANT_STATE_CONFLICT}).`)
  suspend(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<PlatformTenantDetail> {
    if (!tenantSuspendRequestSchema.safeParse(body).success) throw bad();
    return guarded(this.tenants.suspend(uuidParam(id), this.#admin(req)));
  }

  @Post(':id/reactivate')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformReactivateTenant',
    summary: 'Reactivate a suspended tenant; sessions from before the suspension stay void.',
  })
  @ApiOkResponse({ type: PlatformTenantDetailDto })
  @ApiProblemResponse(400, `Malformed id or body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown tenant (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(409, `Not suspended (${P.TENANT_STATE_CONFLICT}).`)
  reactivate(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<PlatformTenantDetail> {
    if (!emptyBodyRequestSchema.safeParse(body).success) throw bad();
    return guarded(this.tenants.reactivate(uuidParam(id), this.#admin(req)));
  }

  @Patch(':id/subscription')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformChangeSubscription',
    summary: 'Change plan and/or quotas; quotas below current usage are saved with a warning.',
  })
  @ApiBody({ type: PlatformSubscriptionChangeRequestDto })
  @ApiOkResponse({ type: PlatformSubscriptionChangeResponseDto })
  @ApiProblemResponse(400, `Malformed body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown tenant (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(422, `Unknown or retired plan (${P.PROVISION_PLAN_UNKNOWN}).`)
  changeSubscription(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<SubscriptionChangeResponse> {
    const parsed = subscriptionChangeRequestSchema.safeParse(body);
    if (!parsed.success) throw bad();
    return guarded(this.tenants.changeSubscription(uuidParam(id), parsed.data, this.#admin(req)));
  }

  @Post(':id/domains')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'platformAddDomain', summary: 'Add a custom hostname to a tenant.' })
  @ApiBody({ type: PlatformDomainRequestDto })
  @ApiCreatedResponse({ type: PlatformDomainDto })
  @ApiProblemResponse(400, `Malformed hostname (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown tenant (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(409, `Hostname taken (${P.DOMAIN_TAKEN}).`)
  @ApiProblemResponse(
    422,
    `Platform, root or reserved name, or too many (${P.DOMAIN_PROTECTED}, ${P.DOMAIN_LIMIT_REACHED}).`,
  )
  addDomain(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<TenantDomain> {
    const parsed = tenantDomainRequestSchema.safeParse(body);
    if (!parsed.success) throw bad();
    return guarded(this.tenants.addDomain(uuidParam(id), parsed.data.hostname, this.#admin(req)));
  }

  @Post(':id/domains/remove')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformRemoveDomain',
    summary: 'Remove a custom hostname; the default one stays. Resolution caches clear everywhere.',
  })
  @ApiBody({ type: PlatformDomainRequestDto })
  @ApiNoContentResponse({ description: 'Removed.' })
  @ApiProblemResponse(400, `Malformed id or body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown tenant or hostname (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(409, `The default hostname (${P.DOMAIN_IS_DEFAULT}).`)
  async removeDomain(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const parsed = tenantDomainRequestSchema.safeParse(body);
    if (!parsed.success) throw bad();
    await guarded(this.tenants.removeDomain(uuidParam(id), parsed.data.hostname, this.#admin(req)));
  }

  @Post(':id/owner-activation-link')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformReissueOwnerLink',
    summary: 'Reissue the activation link of the original owner while still invited; shown once.',
  })
  @ApiOkResponse({ type: CredentialLinkResponseDto })
  @ApiProblemResponse(400, `Malformed id or body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown tenant (${API_ERROR_CODES.NOT_FOUND}).`)
  @ApiProblemResponse(409, `The owner is no longer invited (${P.OWNER_NOT_INVITED}).`)
  @ApiProblemResponse(503, `Link origin unusable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`)
  async reissueOwnerLink(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<CredentialLinkResponse> {
    if (!emptyBodyRequestSchema.safeParse(body).success) throw bad();
    const tenantId = uuidParam(id);
    const known = await guarded(this.tenants.get(tenantId)); // 404 for an unknown tenant, nothing written
    const root = this.config.tenantRootDomain;
    const link = this.#linkBuilder(req, known.defaultHostname ?? `x.${root ?? 'invalid'}`);
    const issued = await guarded(this.tenants.reissueOwnerLink(tenantId, this.#admin(req)));
    return link(issued.domain, issued.token, issued.expiresAt);
  }

  /** The verified Super Admin and the trusted request facts; never taken from a body. */
  #admin(req: Request): AdminContext {
    const principal = platformPrincipalOf(req);
    if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    return { adminId: principal.adminId, ip: req.ip ?? null, requestId: requestIdOf(req) };
  }

  /**
   * Builds `<scheme>://<tenant host>[:port]/kich-hoat#<token>` with the scheme of THIS request
   * (req.protocol: X-Forwarded-Proto only from a TRUST_PROXY peer) and the port of the Host it came
   * on; the tenant host is the tenant's own default hostname. Validated with that real host and a
   * dummy token BEFORE any write (503 when the deployment cannot produce a valid link), so no link is ever lost.
   */
  #linkBuilder(
    req: Request,
    tenantHost: string,
  ): (host: string, token: string, expiresAt: Date) => CredentialLinkResponse {
    const values = req.headersDistinct.host ?? [];
    const platformHost = normalizeHost(values[0], values);
    const root = this.config.tenantRootDomain;
    if (platformHost === undefined || root === undefined) throw unavailable();
    const port = /:([0-9]+)$/.exec(values[0]!)?.[1];
    const build = (host: string, token: string, expiresAt: Date): CredentialLinkResponse => {
      const link = `${req.protocol}://${host}${port === undefined ? '' : `:${port}`}${CREDENTIAL_LINK_PATHS.activation}#${token}`;
      const reply = credentialLinkResponseSchema.safeParse({
        link,
        expiresAt: expiresAt.toISOString(),
      });
      if (!reply.success) throw unavailable();
      return reply.data;
    };
    build(tenantHost, 'A'.repeat(43), new Date(0)); // the real host, a dummy token
    return build;
  }
}

const unavailable = () => new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE);

/** GET /api/platform/plans: the active plans for the create-tenant form (no tenant, no cursor). */
@ApiTags('platform-tenants')
@Controller('platform/plans')
@Platform()
export class PlatformPlansController {
  constructor(@Inject(PlatformTenantsService) private readonly tenants: PlatformTenantsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'platformListPlans',
    summary: 'Active plans (code, name, default quotas), at most 100.',
  })
  @ApiOkResponse({ type: PlatformPlanListDto })
  list(): Promise<PlatformPlanListResponse> {
    return guarded(this.tenants.listPlans());
  }
}
