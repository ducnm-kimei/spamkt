// S3-16e; US-INB-15; brainstorm §3.8; permissions.md §2, §8; CLAUDE.md invariants 1, 2, 7:
// report.view (all/branch/own; 403 without) scope + UI branch filter go to the SQL: out of scope
// is not counted (200, aggregates). Numbers, ids and staff/branch names only; no-store.
import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  APPOINTMENT_REPORT_DEFAULT_DAYS,
  APPOINTMENT_REPORT_MAX_DAYS,
  APPOINTMENT_REPORT_MAX_ROWS,
  APPOINTMENT_REPORT_TIME_ZONE,
  type AppointmentReport,
  appointmentReportQuerySchema,
  RESPONSE_REPORT_DEFAULT_DAYS,
  RESPONSE_REPORT_MAX_DAYS,
  RESPONSE_REPORT_MAX_ROWS as MAX_ROWS,
  RESPONSE_REPORT_TIME_ZONE,
  type ResponseMetrics,
  type ResponseTimeReport,
  responseTimeReportQuerySchema,
  SLA_MINUTES_MAX,
  SLA_MINUTES_MIN,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { INVALID_BRANCH_FILTER, parseBranchFilter } from '../rbac/scope-sql.js';
import { AppointmentReportService } from './appointment-report.service.js';
import { ResponseTimesService } from './response-times.service.js';

const COUNT = { type: 'integer', minimum: 0 } as const;
const SECONDS = { type: 'integer', minimum: 0, nullable: true } as const;

export class ResponseMetricsDto implements ResponseMetrics {
  @ApiProperty({ ...COUNT, description: 'Conversations with a customer wait in the range.' })
  conversations!: number;
  @ApiProperty({ ...COUNT, description: 'First responses recorded.' })
  answered!: number;
  @ApiProperty({ ...COUNT, description: 'Answered within the current threshold (0 when off).' })
  answeredWithinSla!: number;
  @ApiProperty({ ...COUNT, description: 'Open waits already past the current threshold.' })
  overdueOpen!: number;
  @ApiProperty({
    type: 'number',
    minimum: 0,
    maximum: 1,
    nullable: true,
    description: 'answeredWithinSla / (answered + overdueOpen); null when off or nothing counts.',
  })
  withinSlaRate!: number | null;
  @ApiProperty({ ...SECONDS, description: 'Median first response time, rounded.' })
  medianSeconds!: number | null;
  @ApiProperty({ ...SECONDS, description: '90th percentile first response time, rounded.' })
  p90Seconds!: number | null;
}
export class ResponseTimeChannelAccountDto extends ResponseMetricsDto {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Zalo display name; null if unknown.' })
  channelAccountName!: string | null;
}
export class ResponseTimeResponderDto extends ResponseMetricsDto {
  @ApiProperty({ enum: ['staff', 'other_device'], description: 'other_device: the spa phone.' })
  origin!: 'staff' | 'other_device';
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) userId!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Staff name; null for the phone.' })
  name!: string | null;
}
export class ResponseTimeReportDto implements ResponseTimeReport {
  @ApiProperty({ format: 'date' }) from!: string;
  @ApiProperty({ format: 'date' }) to!: string;
  @ApiProperty({ enum: [RESPONSE_REPORT_TIME_ZONE] }) timeZone!: typeof RESPONSE_REPORT_TIME_ZONE;
  @ApiProperty({
    type: 'integer',
    minimum: SLA_MINUTES_MIN,
    maximum: SLA_MINUTES_MAX,
    nullable: true,
    description: 'Threshold used; null = SLA off.',
  })
  slaMinutes!: number | null;
  @ApiProperty({ type: ResponseMetricsDto }) totals!: ResponseMetricsDto;
  @ApiProperty({ type: [ResponseTimeChannelAccountDto], maxItems: MAX_ROWS })
  byChannelAccount!: ResponseTimeChannelAccountDto[];
  @ApiProperty({ type: [ResponseTimeResponderDto], maxItems: MAX_ROWS })
  byResponder!: ResponseTimeResponderDto[];
}

const NO_SHOW_RATE = {
  type: 'number',
  minimum: 0,
  maximum: 1,
  nullable: true,
  description: 'no_show / (completed + no_show); null when both are 0.',
} as const;

export class AppointmentStatusCountsDto {
  @ApiProperty({ ...COUNT }) pending!: number;
  @ApiProperty({ ...COUNT }) proposed!: number;
  @ApiProperty({ ...COUNT }) confirmed!: number;
  @ApiProperty({ ...COUNT }) rejected!: number;
  @ApiProperty({ ...COUNT }) checked_in!: number;
  @ApiProperty({ ...COUNT }) in_progress!: number;
  @ApiProperty({ ...COUNT }) completed!: number;
  @ApiProperty({ ...COUNT }) cancelled!: number;
  @ApiProperty({ ...COUNT }) no_show!: number;
}
export class AppointmentSourceCountsDto {
  @ApiProperty({ ...COUNT }) booking_link!: number;
  @ApiProperty({ ...COUNT }) staff!: number;
  @ApiProperty({ ...COUNT }) customer_app!: number;
  @ApiProperty({ ...COUNT }) walk_in!: number;
}
export class AppointmentMetricsDto {
  @ApiProperty({ type: AppointmentStatusCountsDto }) byStatus!: AppointmentStatusCountsDto;
  @ApiProperty({ ...COUNT, description: 'Distinct customers of completed appointments.' })
  customerCount!: number;
  @ApiProperty({ ...COUNT, description: 'Minutes check-in to completion, completed only.' })
  workedMinutes!: number;
  @ApiProperty({ ...COUNT, description: 'Minutes of scheduled shifts.' })
  scheduledMinutes!: number;
  @ApiProperty(NO_SHOW_RATE) noShowRate!: number | null;
}
export class AppointmentReportTotalsDto extends AppointmentMetricsDto {
  @ApiProperty({ ...COUNT, description: 'Appointments without a performer.' })
  unassignedCount!: number;
}
export class AppointmentReportBranchDto extends AppointmentMetricsDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty() branchName!: string;
}
export class AppointmentReportPerformerDto extends AppointmentMetricsDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
}
export class AppointmentReportDto implements AppointmentReport {
  @ApiProperty({ format: 'date' }) from!: string;
  @ApiProperty({ format: 'date' }) to!: string;
  @ApiProperty({ enum: [APPOINTMENT_REPORT_TIME_ZONE] })
  timeZone!: typeof APPOINTMENT_REPORT_TIME_ZONE;
  @ApiProperty({ type: AppointmentReportTotalsDto }) totals!: AppointmentReportTotalsDto;
  @ApiProperty({ type: [AppointmentReportBranchDto], maxItems: APPOINTMENT_REPORT_MAX_ROWS })
  byBranch!: AppointmentReportBranchDto[];
  @ApiProperty({ type: [AppointmentReportPerformerDto], maxItems: APPOINTMENT_REPORT_MAX_ROWS })
  byPerformer!: AppointmentReportPerformerDto[];
  @ApiProperty({ type: AppointmentSourceCountsDto }) bySource!: AppointmentSourceCountsDto;
}

export const REPORT_MODELS = {
  AppointmentStatusCountsDto,
  AppointmentSourceCountsDto,
  AppointmentReportTotalsDto,
  AppointmentReportBranchDto,
  AppointmentReportPerformerDto,
  AppointmentReportDto,
  ResponseMetricsDto,
  ResponseTimeChannelAccountDto,
  ResponseTimeResponderDto,
  ResponseTimeReportDto,
};

@ApiTags('reports')
@Controller('reports')
export class ReportController {
  constructor(
    @Inject(ResponseTimesService) private readonly responseTimes: ResponseTimesService,
    @Inject(AppointmentReportService) private readonly appointments: AppointmentReportService,
  ) {}

  @Get('response-times')
  @RequirePermission('report.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getResponseTimeReport',
    summary: 'First response times by Zalo account and responder, by Vietnam day.',
    description: `Days in ${RESPONSE_REPORT_TIME_ZONE}; default the last ${RESPONSE_REPORT_DEFAULT_DAYS} days to today, at most ${RESPONSE_REPORT_MAX_DAYS}. Out-of-scope data is not counted.`,
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description:
      'Comma-separated branch ids (or repeated); narrows to the accounts listed for these branches, only within the scope.',
    schema: { type: 'string' },
  })
  @ApiOkResponse({ type: ResponseTimeReportDto })
  @ApiProblemResponse(
    400,
    `Unknown key, malformed day, from after to or more than ${RESPONSE_REPORT_MAX_DAYS} days (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing report.view (PERMISSION_DENIED).')
  async getResponseTimes(@Req() req: Request): Promise<ResponseTimeReport> {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const branchFilter = parseBranchFilter(raw);
    const { branchIds: _ignored, ...rest } = raw;
    void _ignored;
    const query = responseTimeReportQuerySchema.safeParse(rest);
    if (!query.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'report.view', branchFilter);
    return guarded(this.responseTimes.report(actorOf(req), access, query.data));
  }

  @Get('appointments')
  @RequirePermission('report.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getAppointmentReport',
    summary: 'Appointments by status, performer and branch, with worked and scheduled minutes.',
    description: `Days in ${APPOINTMENT_REPORT_TIME_ZONE}; default the last ${APPOINTMENT_REPORT_DEFAULT_DAYS} days to today, at most ${APPOINTMENT_REPORT_MAX_DAYS}. Out-of-scope data is not counted. No revenue, customer name, phone or note.`,
  })
  @ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date' } })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description: 'Comma-separated branch ids (or repeated); only narrows the scope.',
    schema: { type: 'string' },
  })
  @ApiQuery({
    name: 'performerUserId',
    required: false,
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiOkResponse({ type: AppointmentReportDto })
  @ApiProblemResponse(
    400,
    `Unknown key, malformed day or id, from after to or more than ${APPOINTMENT_REPORT_MAX_DAYS} days (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, 'Missing report.view (PERMISSION_DENIED).')
  async getAppointmentReport(@Req() req: Request): Promise<AppointmentReport> {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const branchFilter = parseBranchFilter(raw);
    const { branchIds: _ignored, ...rest } = raw;
    void _ignored;
    const query = appointmentReportQuerySchema.safeParse(rest);
    if (!query.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'report.view', branchFilter);
    return guarded(this.appointments.report(actorOf(req), access, query.data));
  }
}
