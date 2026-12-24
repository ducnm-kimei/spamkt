import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOperation,
  ApiOkResponse,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { InboxMessageDto } from '../chat/inbox.dto.js';
import { BookingLinkService } from './booking-link.service.js';

class CreateBookingLinkDto {
  @ApiProperty({ format: 'uuid', description: 'Idempotency key.' }) externalMessageId!: string;
  @ApiProperty({
    format: 'uuid',
    required: false,
    description: 'Branch of the link; required when the account serves several choosable branches.',
  })
  branchId?: string;
}
class BookingLinkBranchDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
}
class BookingLinkBranchesDto {
  @ApiProperty({ type: [BookingLinkBranchDto] }) branches!: BookingLinkBranchDto[];
}
class BookingLinkDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
}
class BookingLinkResponseDto {
  @ApiProperty({ type: BookingLinkDto }) link!: BookingLinkDto;
  @ApiProperty({ type: InboxMessageDto }) message!: InboxMessageDto;
  @ApiProperty() replayed!: boolean;
}
@ApiTags('booking')
@Controller('conversations')
export class BookingLinkController {
  constructor(@Inject(BookingLinkService) private readonly service: BookingLinkService) {}
  @Get(':id/booking-link/branches')
  @RequirePermission('appointment.create')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'bookingLinkBranches',
    summary: 'Branches a booking link from this conversation may carry (ADR 0003 M10).',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: BookingLinkBranchesDto })
  @ApiProblemResponse(
    403,
    'PERMISSION_DENIED: missing appointment.create, customer.view or chat.send.',
  )
  @ApiProblemResponse(404, 'Conversation or customer outside scope, or no choosable branch.')
  @ApiProblemResponse(
    422,
    'BOOKING_LINK_NOT_ALLOWED: requires a one-to-one conversation with a customer.',
  )
  async branches(@Req() req: Request, @Param('id') id: string) {
    return guarded(this.service.branches(actorOf(req), id));
  }
  @Post(':id/booking-link')
  @HttpCode(201)
  @RequirePermission('appointment.create')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'bookingLinkCreate',
    summary: 'Create and queue a booking link for a one-to-one conversation.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: CreateBookingLinkDto })
  @ApiCreatedResponse({ type: BookingLinkResponseDto })
  @ApiOkResponse({ type: BookingLinkResponseDto, description: 'Idempotent replay.' })
  @ApiProblemResponse(400, 'BAD_REQUEST: invalid body.')
  @ApiProblemResponse(
    403,
    'PERMISSION_DENIED: missing appointment.create, customer.view or chat.send.',
  )
  @ApiProblemResponse(404, 'Conversation, customer, branch or replay key outside scope.')
  @ApiProblemResponse(
    409,
    'BOOKING_DISABLED, CHANNEL_ACCOUNT_REMOVED or CHANNEL_ACCOUNT_DISCONNECTED.',
  )
  @ApiProblemResponse(
    422,
    'BOOKING_LINK_NOT_ALLOWED: requires a one-to-one conversation with a customer. ' +
      'BOOKING_LINK_BRANCH_REQUIRED: several choosable branches and no branchId.',
  )
  async create(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    // TenantMiddleware accepted this Host; SameOriginGuard checked its single value. Protocol
    // uses the existing Express TRUST_PROXY policy, never an arbitrary forwarded host header.
    const origin = new URL(`${req.protocol}://${req.headers.host!}`);
    origin.hostname = origin.hostname.replace(/\.$/, '');
    const result = await guarded(
      this.service.create(actorOf(req), id, body, origin.origin, auditContextOf(req)),
    );
    if (result.replayed) res.status(200);
    return result;
  }
}
