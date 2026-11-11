// S3-14a: authenticated device management; identities come exclusively from the principal.
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Module,
  Param,
  Post,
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
  PUSH_DEVICE_MAX,
  PUSH_ENDPOINT_MAX,
  PUSH_ERROR_CODES,
  PUSH_PLATFORM_VALUES,
  pushSubscribeRequestSchema,
  type PushDevice,
  type PushDeviceList,
} from '@spamkt/shared';
import type { Request } from 'express';
import { CryptoModule } from '../../platform/crypto/crypto.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf, guarded } from '../auth/me-sessions.controller.js';
import { PushService } from './push.service.js';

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
export const PUSH_MODELS = {
  PushSubscriptionKeysDto,
  PushSubscriptionDto,
  PushSubscribeRequestDto,
  PushDeviceDto,
  PushDeviceListDto,
};

@ApiTags('push')
@Controller('push/subscriptions')
export class PushController {
  constructor(@Inject(PushService) private readonly push: PushService) {}

  @Post()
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

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listPushSubscriptions' })
  @ApiOkResponse({ type: PushDeviceListDto })
  @ApiProblemResponse(401, 'Authentication required (AUTH_UNAUTHENTICATED).')
  list(@Req() req: Request): Promise<PushDeviceList> {
    return guarded(this.push.list(actorOf(req)));
  }

  @Delete(':id')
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
}

@Module({ imports: [CryptoModule], controllers: [PushController], providers: [PushService] })
export class PushModule {}
