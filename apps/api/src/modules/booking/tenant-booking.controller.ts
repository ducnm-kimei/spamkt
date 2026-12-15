import { Controller, Get, Header, Inject, Patch, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { TenantBookingService } from './tenant-booking.service.js';

class BookingTemplateDto {
  @ApiProperty() text!: string;
  @ApiProperty() isDefault!: boolean;
}
class BookingTemplatesDto {
  @ApiProperty({ type: BookingTemplateDto }) received!: BookingTemplateDto;
  @ApiProperty({ type: BookingTemplateDto }) confirmed!: BookingTemplateDto;
  @ApiProperty({ type: BookingTemplateDto }) proposed!: BookingTemplateDto;
  @ApiProperty({ type: BookingTemplateDto }) rejected!: BookingTemplateDto;
  @ApiProperty({ type: BookingTemplateDto }) reminder_24h!: BookingTemplateDto;
  @ApiProperty({ type: BookingTemplateDto }) reminder_2h!: BookingTemplateDto;
}
class BookingReminderSettingsDto {
  @ApiProperty() reminder_24h!: boolean;
  @ApiProperty() reminder_2h!: boolean;
}
class BookingSettingsDto {
  @ApiProperty() publicEnabled!: boolean;
  @ApiProperty({ type: BookingTemplatesDto }) messageTemplates!: BookingTemplatesDto;
  @ApiProperty({ type: BookingReminderSettingsDto }) reminders!: BookingReminderSettingsDto;
  @ApiProperty({ type: String, nullable: true }) consentTextVersion!: string | null;
  @ApiProperty({ enum: shared.OVERLAP_POLICIES }) overlapPolicy!: shared.OverlapPolicy;
  @ApiProperty({ enum: shared.START_MODES }) startMode!: shared.StartMode;
}
class TemplatePatchDto {
  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 1000 }) received?:
    string | null;
  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 1000 }) confirmed?:
    string | null;
  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 1000 }) proposed?:
    string | null;
  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 1000 }) rejected?:
    string | null;
  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 1000 }) reminder_24h?:
    string | null;
  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 1000 }) reminder_2h?:
    string | null;
}
class ReminderTogglesDto {
  @ApiProperty({ required: false }) reminder_24h?: boolean;
  @ApiProperty({ required: false }) reminder_2h?: boolean;
}
class BookingPatchDto {
  @ApiProperty({ required: false }) publicEnabled?: boolean;
  @ApiProperty({ required: false, type: TemplatePatchDto }) messageTemplates?: TemplatePatchDto;
  @ApiProperty({ required: false, type: ReminderTogglesDto }) reminders?: ReminderTogglesDto;
  @ApiProperty({
    required: false,
    type: String,
    nullable: true,
    pattern: shared.CONSENT_TEXT_VERSION_PATTERN.source,
  })
  consentTextVersion?: string | null;
  @ApiProperty({ required: false, enum: shared.OVERLAP_POLICIES })
  overlapPolicy?: shared.OverlapPolicy;
  @ApiProperty({ required: false, enum: shared.START_MODES }) startMode?: shared.StartMode;
}
@ApiTags('booking')
@Controller('tenant/booking')
export class TenantBookingController {
  constructor(@Inject(TenantBookingService) private readonly svc: TenantBookingService) {}
  @Get()
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getTenantBooking',
    summary: 'Effective tenant booking settings; any granted scope.',
  })
  @ApiOkResponse({ type: BookingSettingsDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED: missing booking.settings.')
  @ApiProblemResponse(404, 'NOT_FOUND: tenant unavailable.')
  get(@Req() req: Request) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.get(actorOf(req)));
  }
  @Patch()
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'patchTenantBooking',
    summary: 'Update booking settings; requires all scope. Null templates restore defaults.',
  })
  @ApiBody({ type: BookingPatchDto })
  @ApiOkResponse({ type: BookingSettingsDto })
  @ApiProblemResponse(
    400,
    'BAD_REQUEST, CONSENT_VERSION_REQUIRED or TEMPLATE_INVALID_CHARACTER, TEMPLATE_EMPTY, TEMPLATE_TOO_LONG, TEMPLATE_VARIABLE_INVALID, TEMPLATE_CONTAINS_PHONE, TEMPLATE_RENDERED_TOO_LONG; detail contains only the template key.',
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'PERMISSION_DENIED: booking.settings all required.')
  @ApiProblemResponse(404, 'NOT_FOUND: tenant unavailable.')
  patch(@Req() req: Request) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.patch(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
}
