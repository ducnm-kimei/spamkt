// S7-11a: documented, uncached, read-only campaign report endpoint.
import { Controller, Get, Header, Inject, Param, Req } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { CampaignReportService } from './campaign-report.service.js';

export class CampaignReportCodeCountDto {
  @ApiProperty({ type: String, pattern: '^[a-z][a-z0-9_]{0,39}$' }) code!: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) count!: number;
}

export class CampaignReportFailuresDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) total!: number;
  @ApiProperty({ type: [CampaignReportCodeCountDto] }) byCode!: CampaignReportCodeCountDto[];
}

export class CampaignReportSkippedDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) total!: number;
  @ApiProperty({ type: [CampaignReportCodeCountDto] }) byReason!: CampaignReportCodeCountDto[];
}

export class CampaignReportMetricsDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) expected!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) sent!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) waiting!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) replied!: number;
  @ApiProperty({ type: Number, minimum: 0, maximum: 1, nullable: true }) repliedRate!:
    number | null;
  @ApiProperty({ type: CampaignReportFailuresDto }) unknown!: CampaignReportFailuresDto;
  @ApiProperty({ type: CampaignReportFailuresDto }) failed!: CampaignReportFailuresDto;
  @ApiProperty({ type: CampaignReportSkippedDto }) skipped!: CampaignReportSkippedDto;
  @ApiProperty({ type: 'integer', minimum: 0 }) bookings!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) bookingsCompleted!: number;
}

export class CampaignReportStepDto extends CampaignReportMetricsDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 5 }) stepNo!: number;
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) customersAtStep!: number | null;
}

export class CampaignReportDto implements shared.CampaignReport {
  @ApiProperty({ format: 'uuid' }) campaignId!: string;
  @ApiProperty({ type: String, enum: [...shared.CAMPAIGN_KINDS] })
  kind!: (typeof shared.CAMPAIGN_KINDS)[number];
  @ApiProperty({ type: String, enum: [shared.CAMPAIGN_REPORT_TIME_ZONE] })
  timeZone!: typeof shared.CAMPAIGN_REPORT_TIME_ZONE;
  @ApiProperty({ type: String, format: 'date', nullable: true }) from!: string | null;
  @ApiProperty({ type: String, format: 'date', nullable: true }) to!: string | null;
  @ApiProperty({ type: CampaignReportMetricsDto }) totals!: CampaignReportMetricsDto;
  @ApiProperty({ type: [CampaignReportStepDto] }) steps!: CampaignReportStepDto[];
}

export class CampaignTotalsReportDto implements shared.CampaignTotalsReport {
  @ApiProperty({ type: String, format: 'date' }) from!: string;
  @ApiProperty({ type: String, format: 'date' }) to!: string;
  @ApiProperty({ type: String, enum: [shared.CAMPAIGN_REPORT_TIME_ZONE] })
  timeZone!: typeof shared.CAMPAIGN_REPORT_TIME_ZONE;
  @ApiProperty({ type: 'integer', minimum: 0 }) campaigns!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) sent!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) unknown!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) replied!: number;
  @ApiProperty({ type: Number, minimum: 0, maximum: 1, nullable: true }) repliedRate!:
    number | null;
  @ApiProperty({ type: 'integer', minimum: 0 }) bookings!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) bookingsCompleted!: number;
}

@ApiTags('campaign')
@Controller()
export class CampaignReportController {
  constructor(@Inject(CampaignReportService) private readonly service: CampaignReportService) {}

  @Get('reports/campaigns')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCampaignTotalsReport',
    summary: 'Read campaign totals within the caller campaign scope.',
    description: `Vietnam calendar days; defaults to the last ${shared.CAMPAIGN_TOTALS_DEFAULT_DAYS} days through today, at most ${shared.CAMPAIGN_REPORT_MAX_DAYS} days. Requires campaign.create or campaign.approve.`,
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    schema: { type: 'string' },
    description: 'Comma-separated branch ids (or repeated); only narrows campaign scope.',
  })
  @ApiOkResponse({ type: CampaignTotalsReportDto })
  @ApiProblemResponse(
    400,
    'Invalid query or date range (BAD_REQUEST), or malformed branchIds (INVALID_BRANCH_FILTER).',
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(
    403,
    'Missing campaign permission (PERMISSION_DENIED) or plan feature (CAMPAIGN_DISABLED).',
  )
  async getTotals(@Req() req: Request): Promise<shared.CampaignTotalsReport> {
    return guarded(this.service.totals(actorOf(req), req.query));
  }

  @Get('campaigns/:id/report')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCampaignReport',
    summary: 'Read aggregate delivery and booking metrics for one campaign.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiOkResponse({ type: CampaignReportDto })
  @ApiProblemResponse(400, 'Malformed or incomplete date range (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing campaign access or campaign feature (PERMISSION_DENIED).')
  @ApiProblemResponse(404, 'Campaign outside the caller scope (NOT_FOUND).')
  async getReport(@Req() req: Request, @Param('id') id: string): Promise<shared.CampaignReport> {
    return guarded(this.service.report(actorOf(req), id, req.query));
  }
}
