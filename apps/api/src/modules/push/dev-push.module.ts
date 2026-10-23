// Development-only push check endpoints (S0-11c; CLAUDE.md invariants 1, 2, 7, 10). DevPushModule
// .register(config) returns an empty module unless config.nodeEnv is 'development' and tenants are
// routed by Host (multi_tenant): production, test and unset NODE_ENV have no route, no
// DevPushService (the sender) and no VAPID access (the config never reads the key file outside
// development, push.ts). The service refuses to exist outside development too. Exact paths, no
// global prefix: /healthz and /readyz are untouched; Caddy serves them as /api/dev/push/*.
// TenantMiddleware runs first on purpose: an unknown Host is its 404 before any check here, so the
// Host the origin is compared with is a tenant's host, and every registration is bound to that
// tenant (a handle from another tenant's host is the same 404 as an unknown one).
//
// No authentication (S0 has none): the routes take no recipient, tenant, URL or text, only a
// browser subscription and the opaque handle it got back; the sender delivers one fixed synthetic
// notification. Authenticated 403/scope tests start in S1 with real push (S3), which gets its own
// permission-filtered contracts and never reuses these handles.
// Requests must be same-origin and declare Content-Type application/json (the shared policy of
// platform/security/same-origin.guard.ts, global since S1-02), then parse with the strict
// @spamkt/shared schemas. Errors are problem+json with fixed codes; every answer (problems
// included) is no-store. Nothing here logs a body, endpoint or key.
import {
  Body,
  type CanActivate,
  Controller,
  type DynamicModule,
  type ExecutionContext,
  Header,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  type ApiResponseOptions,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  API_ERROR_CODES,
  DEV_PUSH_ENDPOINT_MAX,
  DEV_PUSH_ERROR_CODES,
  type DevPushSubscribeResponse,
  devPushSubscribeRequestSchema,
  type DevPushTestResponse,
  devPushTestRequestSchema,
  PROBLEM_CONTENT_TYPE,
} from '@spamkt/shared';
import { type ApiConfig, routesByHost } from '../../platform/config/config.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ProblemDto } from '../../platform/openapi/dto.js';
import { assertSameOriginJson } from '../../platform/security/same-origin.guard.js';
import { tenantIdOf } from '../../platform/tenant/tenant.js';
import { DevPushService } from './dev-push.service.js';

const HANDLE_PATTERN = '^[A-Za-z0-9_-]{43}$';
const BASE64URL_PATTERN = '^[A-Za-z0-9_-]+={0,2}$';

class DevPushSubscriptionKeysDto {
  @ApiProperty({ pattern: BASE64URL_PATTERN, maxLength: 100, description: 'P-256 point.' })
  p256dh!: string;

  @ApiProperty({ pattern: BASE64URL_PATTERN, maxLength: 30, description: '16-byte secret.' })
  auth!: string;
}

/** PushSubscription.toJSON(); the endpoint must be a known browser push service (https). */
class DevPushSubscriptionDto {
  @ApiProperty({ format: 'uri', pattern: '^https://', maxLength: DEV_PUSH_ENDPOINT_MAX })
  endpoint!: string;

  @ApiPropertyOptional({ type: 'number', minimum: 0, nullable: true, description: 'Ignored.' })
  expirationTime?: number | null;

  @ApiProperty({ type: DevPushSubscriptionKeysDto })
  keys!: DevPushSubscriptionKeysDto;
}

class DevPushSubscribeRequestDto {
  @ApiProperty({ type: DevPushSubscriptionDto })
  subscription!: DevPushSubscriptionDto;
}

class DevPushSubscribeResponseDto implements DevPushSubscribeResponse {
  @ApiProperty({ pattern: HANDLE_PATTERN, description: 'Opaque; selects this registration only.' })
  handle!: string;

  @ApiProperty({
    format: 'date-time',
    description: 'Then (or on any API restart) the registration is gone: register again.',
  })
  expiresAt!: string;

  @ApiProperty({ minLength: 87, maxLength: 87, description: 'VAPID applicationServerKey.' })
  vapidPublicKey!: string;
}

class DevPushTestRequestDto {
  @ApiProperty({ pattern: HANDLE_PATTERN })
  handle!: string;
}

class DevPushTestResponseDto implements DevPushTestResponse {
  @ApiProperty({ enum: ['accepted'], description: 'The push service accepted the notification.' })
  status!: 'accepted';
}

/** Swagger classes of this module, also checked against the zod contracts by the tests. */
export const DEV_PUSH_MODELS = {
  DevPushSubscriptionKeysDto,
  DevPushSubscriptionDto,
  DevPushSubscribeRequestDto,
  DevPushSubscribeResponseDto,
  DevPushTestRequestDto,
  DevPushTestResponseDto,
};

/** The tenant TenantMiddleware resolved from Host; never missing after it (a 403 if it were). */
function tenantOf(req: Request): string {
  const tenantId = tenantIdOf(req);
  if (tenantId === undefined) throw new AppException(403, API_ERROR_CODES.FORBIDDEN);
  return tenantId;
}

/** Every answer of these routes is no-store (ProblemFilter also sets it on problems); then a
 * resolved tenant and same origin (403 FORBIDDEN), then JSON (415). The global SameOriginGuard
 * runs first and applies the same policy (assertSameOriginJson). */
@Injectable()
export class DevPushRequestGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    http.getResponse<Response>().setHeader('Cache-Control', 'no-store');
    const req = http.getRequest<Request>();
    tenantOf(req);
    assertSameOriginJson(req); // also global (SameOriginGuard); kept here as this route's contract
    return true;
  }
}

const problem = (status: number, description: string, extra: ApiResponseOptions = {}) =>
  ApiResponse({
    ...extra,
    status,
    description,
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: getSchemaPath(ProblemDto) } } },
  });

@ApiTags('dev-push')
@Controller('dev/push')
@UseGuards(DevPushRequestGuard)
export class DevPushController {
  constructor(@Inject(DevPushService) private readonly push: DevPushService) {}

  @Post('subscribe')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'devPushSubscribe',
    summary: 'Development only (absent in production): register a browser push subscription.',
  })
  @ApiBody({ type: DevPushSubscribeRequestDto })
  @ApiOkResponse({ type: DevPushSubscribeResponseDto, description: 'Registered.' })
  @problem(
    400,
    `Malformed JSON (BAD_REQUEST) or subscription (${DEV_PUSH_ERROR_CODES.INVALID_SUBSCRIPTION}).`,
  )
  @problem(403, 'Cross-origin request (FORBIDDEN).')
  @problem(415, 'Not application/json (UNSUPPORTED_MEDIA_TYPE).')
  @problem(503, `Push not configured (${DEV_PUSH_ERROR_CODES.NOT_CONFIGURED}).`)
  subscribe(@Req() req: Request, @Body() body: unknown): DevPushSubscribeResponse {
    const parsed = devPushSubscribeRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, DEV_PUSH_ERROR_CODES.INVALID_SUBSCRIPTION);
    return this.push.subscribe(tenantOf(req), parsed.data.subscription);
  }

  @Post('test')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'devPushTest',
    summary: 'Development only (absent in production): send the fixed test notification.',
  })
  @ApiBody({ type: DevPushTestRequestDto })
  @ApiOkResponse({ type: DevPushTestResponseDto, description: 'Accepted by the push service.' })
  @problem(400, 'Malformed JSON or handle (BAD_REQUEST).')
  @problem(403, 'Cross-origin request (FORBIDDEN).')
  @problem(404, `Unknown or expired handle (${DEV_PUSH_ERROR_CODES.REGISTRATION_NOT_FOUND}).`)
  @problem(410, `Subscription gone (${DEV_PUSH_ERROR_CODES.SUBSCRIPTION_EXPIRED}).`)
  @problem(415, 'Not application/json (UNSUPPORTED_MEDIA_TYPE).')
  @problem(429, `Tested moments ago (${DEV_PUSH_ERROR_CODES.TEST_COOLDOWN}).`, {
    headers: {
      'Retry-After': {
        description: 'Seconds to wait before testing this endpoint again.',
        schema: { type: 'integer', minimum: 1 },
      },
    },
  })
  @problem(
    502,
    `Push service refused (${DEV_PUSH_ERROR_CODES.AUTH_REJECTED}, ${DEV_PUSH_ERROR_CODES.DELIVERY_FAILED}).`,
  )
  @problem(503, `Push not configured (${DEV_PUSH_ERROR_CODES.NOT_CONFIGURED}).`)
  async test(@Req() req: Request, @Body() body: unknown): Promise<DevPushTestResponse> {
    const parsed = devPushTestRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return this.push.test(tenantOf(req), parsed.data.handle);
  }
}

@Module({})
export class DevPushModule {
  /** The diagnostic routes and sender in development with Host-routed tenants; nothing at all in
   * any other environment, nor in single_tenant (it never reads Host, so no host to bind to). */
  static register(config: Pick<ApiConfig, 'nodeEnv' | 'push' | 'tenancy'>): DynamicModule {
    if (config.nodeEnv !== 'development' || !routesByHost(config.tenancy)) {
      return { module: DevPushModule };
    }
    const { nodeEnv, push } = config;
    return {
      module: DevPushModule,
      controllers: [DevPushController],
      providers: [
        DevPushRequestGuard,
        { provide: DevPushService, useFactory: () => new DevPushService({ nodeEnv, push }) },
      ],
    };
  }
}
