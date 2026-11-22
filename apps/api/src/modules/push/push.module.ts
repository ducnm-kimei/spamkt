// S3-14a/b: authenticated device management and the own-device test push; identities come
// exclusively from the principal. PUSH_REDIS (cooldown) connects lazily, errors dropped (a failed
// call is 503 fail closed; driver errors may quote hosts), disconnected with the module.
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Module,
  type OnModuleDestroy,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  PUSH_SETTING_KINDS,
  PUSH_DISABLEABLE_KINDS,
  notificationSettingsSchema,
  type NotificationSettings,
  PUSH_DEVICE_MAX,
  PUSH_ENDPOINT_MAX,
  PUSH_ERROR_CODES,
  PUSH_PLATFORM_VALUES,
  pushSubscribeRequestSchema,
  pushTestRequestSchema,
  pushOpenedRequestSchema,
  type PushOpenedRequest,
  type PushDevice,
  type PushDeviceList,
  type PushTestRequest,
  type PushTestResponse,
} from '@spamkt/shared';
import type { Request } from 'express';
import { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { CryptoModule } from '../../platform/crypto/crypto.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { AuditModule } from '../audit/audit.module.js';
import { AUTH_REDIS_OPTIONS } from '../auth/login-limiter.js';
import { actorOf, auditContextOf, guarded } from '../auth/me-sessions.controller.js';
import { PUSH_REDIS, PushService } from './push.service.js';
import { PushSettingsService } from './push-settings.service.js';

class PushSubscriptionKeysDto {
  @ApiProperty({ pattern: '^[A-Za-z0-9_-]+={0,2}$', maxLength: 100, description: 'P-256 point.' })
  p256dh!: string;
  @ApiProperty({ pattern: '^[A-Za-z0-9_-]+={0,2}$', maxLength: 30, description: '16-byte secret.' })
  auth!: string;
}
class PushSubscriptionDto {
  @ApiProperty({ format: 'uri', pattern: '^https://', maxLength: PUSH_ENDPOINT_MAX })
  endpoint!: string;
  @ApiPropertyOptional({ type: 'number', minimum: 0, nullable: true, description: 'Ignored.' })
  expirationTime?: number | null;
  @ApiProperty({ type: PushSubscriptionKeysDto })
  keys!: PushSubscriptionKeysDto;
}
class PushSubscribeRequestDto {
  @ApiProperty({ type: PushSubscriptionDto })
  subscription!: PushSubscriptionDto;
}
class PushDeviceDto implements PushDevice {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty({ enum: PUSH_PLATFORM_VALUES })
  platform!: PushDevice['platform'];
  @ApiProperty({ type: String, minLength: 1, maxLength: 60, nullable: true })
  deviceLabel!: string | null;
  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastSuccessAt!: string | null;
  @ApiProperty()
  current!: boolean;
}
class PushDeviceListDto implements PushDeviceList {
  @ApiProperty({ type: [PushDeviceDto], maxItems: PUSH_DEVICE_MAX })
  items!: PushDeviceDto[];
  @ApiProperty({ type: String, minLength: 87, maxLength: 87, nullable: true })
  vapidPublicKey!: string | null;
}
// S3-15e2; US-PUSH-07; brainstorm §3.9; invariants 1, 7, 10: kind only.
class PushOpenedRequestDto implements PushOpenedRequest {
  @ApiProperty({ enum: PUSH_SETTING_KINDS })
  kind!: PushOpenedRequest['kind'];
}
class PushTestRequestDto implements PushTestRequest {
  @ApiProperty({ format: 'uuid', description: 'A device of the calling session.' })
  subscriptionId!: string;
}
class PushTestResponseDto implements PushTestResponse {
  @ApiProperty({ enum: ['accepted'], description: 'The push service accepted the notification.' })
  status!: 'accepted';
}
class NotificationSettingsDto implements NotificationSettings {
  @ApiProperty()
  pushEnabled!: boolean;
  @ApiProperty({
    type: 'array',
    items: { type: 'string', enum: [...PUSH_DISABLEABLE_KINDS] },
    maxItems: 9,
    uniqueItems: true,
  })
  kindsDisabled!: NotificationSettings['kindsDisabled'];
  @ApiProperty()
  quietEnabled!: boolean;
  @ApiProperty({ type: String, pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', nullable: true })
  quietStart!: string | null;
  @ApiProperty({ type: String, pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', nullable: true })
  quietEnd!: string | null;
}
export const PUSH_MODELS = {
  PushOpenedRequestDto,
  NotificationSettingsDto,
  PushSubscriptionKeysDto,
  PushSubscriptionDto,
  PushSubscribeRequestDto,
  PushDeviceDto,
  PushDeviceListDto,
  PushTestRequestDto,
  PushTestResponseDto,
};

@ApiTags('push')
@Controller('push')
export class PushController {
  constructor(
    @Inject(PushService) private readonly push: PushService,
    @Inject(PushSettingsService) private readonly settings: PushSettingsService,
  ) {}

  // S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10.
  @Post('opened')
  @HttpCode(204)
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'recordPushOpened' })
  @ApiBody({ type: PushOpenedRequestDto })
  @ApiNoContentResponse({ description: 'Click counted.' })
  @ApiProblemResponse(400, 'Malformed body (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(503, `Metric store unavailable (${PUSH_ERROR_CODES.METRIC_UNAVAILABLE}).`)
  opened(@Req() req: Request, @Body() body: unknown): Promise<void> {
    const actor = actorOf(req);
    const parsed = pushOpenedRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return guarded(this.push.opened(actor, parsed.data));
  }

  @Get('settings')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getPushSettings' })
  @ApiOkResponse({ type: NotificationSettingsDto })
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  getPushSettings(@Req() req: Request): Promise<NotificationSettings> {
    return guarded(this.settings.get(actorOf(req)));
  }

  @Put('settings')
  @HttpCode(200)
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putPushSettings' })
  @ApiBody({ type: NotificationSettingsDto })
  @ApiOkResponse({ type: NotificationSettingsDto })
  @ApiProblemResponse(400, 'Invalid settings or quiet window (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  putPushSettings(@Req() req: Request, @Body() body: unknown): Promise<NotificationSettings> {
    const actor = actorOf(req);
    const parsed = notificationSettingsSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return guarded(this.settings.put(actor, parsed.data, auditContextOf(req)));
  }

  @Post('subscriptions')
  @HttpCode(200)
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'registerPushSubscription' })
  @ApiBody({ type: PushSubscribeRequestDto })
  @ApiOkResponse({ type: PushDeviceDto })
  @ApiProblemResponse(400, 'Invalid subscription (PUSH_SUBSCRIPTION_INVALID).')
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(409, 'Concurrent registration conflict (CONFLICT).')
  register(@Req() req: Request, @Body() body: unknown): Promise<PushDevice> {
    const actor = actorOf(req);
    const parsed = pushSubscribeRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, PUSH_ERROR_CODES.INVALID_SUBSCRIPTION);
    return guarded(this.push.register(actor, parsed.data, req.headers['user-agent']));
  }

  @Get('subscriptions')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listPushSubscriptions' })
  @ApiOkResponse({ type: PushDeviceListDto })
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  list(@Req() req: Request): Promise<PushDeviceList> {
    return guarded(this.push.list(actorOf(req)));
  }

  @Delete('subscriptions/:id')
  @HttpCode(204)
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'deletePushSubscription' })
  @ApiNoContentResponse({ description: 'Removed.' })
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(404, 'Device not found (NOT_FOUND).')
  remove(@Req() req: Request, @Param('id') id: string): Promise<void> {
    return guarded(this.push.remove(actorOf(req), id));
  }

  @Post('test')
  @HttpCode(200)
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'testPushSubscription' })
  @ApiBody({ type: PushTestRequestDto })
  @ApiOkResponse({ type: PushTestResponseDto })
  @ApiProblemResponse(400, 'Malformed body (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(404, 'No such device of the calling session (NOT_FOUND).')
  @ApiProblemResponse(410, `Subscription gone, removed (${PUSH_ERROR_CODES.SUBSCRIPTION_EXPIRED}).`)
  @ApiProblemResponse(429, `Tested moments ago (${PUSH_ERROR_CODES.TEST_COOLDOWN}).`, {
    headers: RETRY_AFTER_HEADER('Seconds to wait before testing this device again.'),
  })
  @ApiProblemResponse(
    502,
    `Push service refused (${PUSH_ERROR_CODES.AUTH_REJECTED}, ${PUSH_ERROR_CODES.DELIVERY_FAILED}).`,
  )
  @ApiProblemResponse(
    503,
    `Push not configured (${PUSH_ERROR_CODES.NOT_CONFIGURED}) or cooldown store down (${PUSH_ERROR_CODES.TEST_UNAVAILABLE}).`,
  )
  test(@Req() req: Request, @Body() body: unknown): Promise<PushTestResponse> {
    const actor = actorOf(req);
    const parsed = pushTestRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return guarded(this.push.test(actor, parsed.data));
  }
}

@Module({
  imports: [CryptoModule, AuditModule],
  controllers: [PushController],
  providers: [
    PushService,
    PushSettingsService,
    {
      provide: PUSH_REDIS,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) => {
        const redis = new Redis({
          ...redisOptions(config.redis),
          ...AUTH_REDIS_OPTIONS,
          lazyConnect: true,
        });
        redis.on('error', () => undefined);
        return redis;
      },
    },
  ],
})
export class PushModule implements OnModuleDestroy {
  constructor(@Inject(PUSH_REDIS) private readonly redis: Redis) {}

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
