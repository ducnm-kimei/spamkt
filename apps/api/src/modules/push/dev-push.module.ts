// Development-only push check endpoints (S0-11c; CLAUDE.md invariants 2, 7, 10). DevPushModule
// .register(config) returns an empty module unless config.nodeEnv is 'development': production,
// test and unset NODE_ENV have no route, no DevPushService (the sender) and no VAPID access (the
// config never reads the key file outside development, push.ts). The service refuses to exist
// outside development too. Exact paths, no global prefix: /healthz and /readyz are untouched;
// Caddy serves them as /api/dev/push/*. The tenant middleware still resolves Host like any route.
//
// No authentication (S0 has none): the routes take no recipient, tenant, URL or text, only a
// browser subscription and the opaque handle it got back; the sender delivers one fixed synthetic
// notification. Authenticated 403/scope tests start in S1 with real push (S3), which gets its own
// permission-filtered contracts and never reuses these handles.
// Requests must be same-origin (Origin required, its host equal to Host; Sec-Fetch-Site, when sent,
// 'same-origin') and application/json, then parse with the strict @spamkt/shared schemas. Errors are
// problem+json with fixed codes; answers are no-store. Nothing here logs a body, endpoint or key.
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
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Request } from 'express';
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
import type { ApiConfig } from '../../platform/config/config.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ProblemDto } from '../../platform/openapi/dto.js';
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

/** One header value: a repeated header (array) is refused like a missing one. */
const single = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;

/** True when the browser says the request comes from a page of this very origin. */
export function isSameOrigin(req: Pick<Request, 'headers'>): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const origin = single(req.headers.origin);
  const host = single(req.headers.host)?.toLowerCase();
  if (origin === undefined || host === undefined || host === '') return false;
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.host === host;
  } catch {
    return false; // includes Origin: null (sandboxed frame, file:, opaque redirect)
  }
}

/** Same origin first (403 FORBIDDEN), then a JSON body (415 UNSUPPORTED_MEDIA_TYPE). */
@Injectable()
export class DevPushRequestGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (!isSameOrigin(req)) throw new AppException(403, API_ERROR_CODES.FORBIDDEN);
    if (req.is('application/json') !== 'application/json') {
      throw new AppException(415, API_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE);
    }
    return true;
  }
}

const problem = (status: number, description: string) =>
  ApiResponse({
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
  subscribe(@Body() body: unknown): DevPushSubscribeResponse {
    const parsed = devPushSubscribeRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, DEV_PUSH_ERROR_CODES.INVALID_SUBSCRIPTION);
    return this.push.subscribe(parsed.data.subscription);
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
  @problem(429, `Tested moments ago (${DEV_PUSH_ERROR_CODES.TEST_COOLDOWN}); see Retry-After.`)
  @problem(
    502,
    `Push service refused (${DEV_PUSH_ERROR_CODES.AUTH_REJECTED}, ${DEV_PUSH_ERROR_CODES.DELIVERY_FAILED}).`,
  )
  @problem(503, `Push not configured (${DEV_PUSH_ERROR_CODES.NOT_CONFIGURED}).`)
  async test(@Body() body: unknown): Promise<DevPushTestResponse> {
    const parsed = devPushTestRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return this.push.test(parsed.data.handle);
  }
}

@Module({})
export class DevPushModule {
  /** The diagnostic routes and sender in development; nothing at all in any other environment. */
  static register(config: Pick<ApiConfig, 'nodeEnv' | 'push'>): DynamicModule {
    if (config.nodeEnv !== 'development') return { module: DevPushModule };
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
