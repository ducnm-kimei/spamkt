// S6-08d; Q-55 (a). Tenant campaign settings (tighten-only), no-store; the service rechecks
// tenant.settings and the plan in withTenant.
import { applyDecorators, Controller, Get, Header, Inject, Patch, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { CampaignSettingsService } from './campaign-settings.service.js';

const HM = { type: String, pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' } as const;
class UnfriendedLimitDto {
  @ApiProperty({ type: 'integer' }) perHour!: number;
  @ApiProperty({ type: 'integer' }) perDay!: number;
}
export class CampaignSettingsDto {
  @ApiProperty({ ...HM, description: 'Local start, 08:00 or later.' }) sendWindowStart!: string;
  @ApiProperty({ ...HM, description: 'Local end, 21:00 or earlier.' }) sendWindowEnd!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 2 }) maxPerCustomer7d!: number;
  @ApiProperty({ type: 'integer', minimum: 5, maximum: 10 }) autoPauseErrorPct!: number;
  @ApiProperty({ type: Boolean }) approvalRequired!: boolean;
  @ApiProperty({ type: UnfriendedLimitDto, description: 'Platform limit, read-only.' })
  unfriendedLimit!: UnfriendedLimitDto;
}
export class CampaignSettingsPatchDto {
  @ApiPropertyOptional(HM) sendWindowStart?: string;
  @ApiPropertyOptional(HM) sendWindowEnd?: string;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 2 }) maxPerCustomer7d?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 5, maximum: 10 }) autoPauseErrorPct?: number;
  @ApiPropertyOptional({ type: Boolean }) approvalRequired?: boolean;
}
const problems = () =>
  applyDecorators(
    ApiProblemResponse(400, 'Body is not a JSON object (BAD_REQUEST).'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(
      403,
      'Missing tenant.settings (PERMISSION_DENIED) or plan without campaign (CAMPAIGN_DISABLED).',
    ),
    ApiProblemResponse(
      422,
      'Unknown key, value outside the platform bounds or start not before end (CAMPAIGN_SETTINGS_INVALID).',
    ),
  );
const KEY = 'tenant.settings';

@ApiTags('campaign')
@Controller('tenant/campaign')
export class CampaignSettingsController {
  constructor(@Inject(CampaignSettingsService) private readonly svc: CampaignSettingsService) {}

  @Get()
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCampaignSettings',
    summary: 'Effective tenant campaign settings.',
  })
  @ApiOkResponse({ type: CampaignSettingsDto })
  @problems()
  async get(@Req() req: Request): Promise<CampaignSettingsDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.get(actorOf(req)));
  }

  @Patch()
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateCampaignSettings',
    summary: 'Tighten tenant campaign settings inside the platform bounds.',
  })
  @ApiBody({ type: CampaignSettingsPatchDto })
  @ApiOkResponse({ type: CampaignSettingsDto })
  @problems()
  async patch(@Req() req: Request): Promise<CampaignSettingsDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.patch(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
}
