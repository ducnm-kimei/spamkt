import { Controller, Get, Header, Req } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { DashboardService } from './dashboard.service.js';

class UnansweredChatsCardDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) awaiting!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) overdueSla!: number;
  @ApiProperty({ type: 'integer', nullable: true, minimum: 1 }) slaMinutes!: number | null;
}

class AffectedCardDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) count!: number;
  @ApiProperty() capped!: boolean;
}

const optionalCount = { type: 'integer', minimum: 0 } as const;

class CampaignBookingsCardDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) bookings!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) completed!: number;
}

class InventoryCardDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) lowStock!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) expiring!: number;
}

class DashboardCardsDto {
  @ApiPropertyOptional({ type: UnansweredChatsCardDto }) unansweredChats?: UnansweredChatsCardDto;
  @ApiPropertyOptional(optionalCount) appointmentsToday?: number;
  @ApiPropertyOptional(optionalCount) appointmentsPending?: number;
  @ApiPropertyOptional(optionalCount) timeOffPending?: number;
  @ApiPropertyOptional(optionalCount) newCustomers7d?: number;
  @ApiPropertyOptional(optionalCount) zaloAlerts?: number;
  @ApiPropertyOptional({ type: AffectedCardDto }) affectedAppointments?: AffectedCardDto;
  @ApiPropertyOptional(optionalCount) unacknowledged?: number;
  @ApiPropertyOptional(optionalCount) autoPausedCampaigns?: number;
  @ApiPropertyOptional({ type: CampaignBookingsCardDto })
  campaignBookings?: CampaignBookingsCardDto;
  @ApiPropertyOptional({ type: InventoryCardDto }) inventory?: InventoryCardDto;
  @ApiPropertyOptional({
    type: 'integer',
    description: 'VND collected today; may be negative (reversals).',
  })
  revenueToday?: number;
}

export class DashboardDto {
  @ApiProperty({ example: '2026-11-22', description: 'Today in Asia/Ho_Chi_Minh.' }) date!: string;
  @ApiProperty({ type: DashboardCardsDto, description: 'A card is absent without its permission.' })
  cards!: DashboardCardsDto;
}

@ApiTags('dashboard')
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly service: DashboardService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getDashboard' })
  @ApiOkResponse({ type: DashboardDto })
  get(@Req() req: Request) {
    return guarded(this.service.get(actorOf(req)));
  }
}
