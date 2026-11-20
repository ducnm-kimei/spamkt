// S5-05a: scoped shift templates, no-store; the service rechecks current grants inside withTenant.
import {
  applyDecorators,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request, Response } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { ShiftTemplateService } from './shift-template.service.js';

const STATUS = { enum: [...shared.SHIFT_TEMPLATE_STATUSES] };
const HM = { type: String, pattern: '^(?:[01]\\d|2[0-3]):[0-5][05]$', example: '08:00' };
export class ShiftTemplateSegmentDto {
  @ApiProperty(HM) startsLocal!: string;
  @ApiProperty({ ...HM, example: '12:00' }) endsLocal!: string;
}
export class CreateShiftTemplateBodyDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 60 }) name!: string;
  @ApiProperty({
    type: [ShiftTemplateSegmentDto],
    minItems: 1,
    maxItems: 6,
    description: 'Ascending local intervals in five-minute steps; no overlap or midnight.',
  })
  segments!: ShiftTemplateSegmentDto[];
}
export class PutShiftTemplateBodyDto extends CreateShiftTemplateBodyDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 2147483647 }) version!: number;
  @ApiProperty(STATUS) status!: 'active' | 'archived';
}
export class ShiftTemplateDto extends PutShiftTemplateBodyDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
}
export class ShiftTemplateWarningDto {
  @ApiProperty({ enum: ['OUTSIDE_OPENING_HOURS'] }) code!: 'OUTSIDE_OPENING_HOURS';
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 6 }) position!: number;
}
export class ShiftTemplateResultDto extends ShiftTemplateDto {
  @ApiProperty({ type: [ShiftTemplateWarningDto] }) warnings!: ShiftTemplateWarningDto[];
}
export class ShiftTemplateListDto {
  @ApiProperty({ type: [ShiftTemplateDto] }) items!: ShiftTemplateDto[];
  @ApiProperty({ description: 'No template, including archived templates, has ever been created.' })
  suggestable!: boolean;
}
export class SuggestedShiftTemplatesDto {
  @ApiProperty({ type: [ShiftTemplateResultDto] }) created!: ShiftTemplateResultDto[];
}
const uuidParam = (name: string) => ({ name, schema: { type: 'string', format: 'uuid' } }) as const;
const problems = () =>
  applyDecorators(
    ApiProblemResponse(400, 'Invalid body (BAD_REQUEST) or overlapping segments (SHIFT_OVERLAP).'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'Missing the route permission (PERMISSION_DENIED).'),
    ApiProblemResponse(
      404,
      'Branch inactive, outside scope, missing, malformed or in another tenant; template missing (NOT_FOUND).',
    ),
    ApiProblemResponse(
      409,
      'Stale version (VERSION_CONFLICT) or active name taken (TEMPLATE_NAME_TAKEN).',
    ),
    ApiProblemResponse(
      422,
      'Archived templates only allow status restoration (TEMPLATE_ARCHIVED).',
    ),
  );

@ApiTags('shift')
@Controller('branches/:branchId/shift-templates')
export class ShiftTemplateController {
  constructor(@Inject(ShiftTemplateService) private readonly svc: ShiftTemplateService) {}

  @Get()
  @RequirePermission('shift.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listShiftTemplates',
    summary: 'List active and archived shift templates of a covered branch.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiOkResponse({ type: ShiftTemplateListDto })
  @problems()
  async list(
    @Req() req: Request,
    @Param('branchId') branchId: string,
  ): Promise<ShiftTemplateListDto> {
    scopeAccessOf(req, 'shift.view');
    return guarded(this.svc.list(actorOf(req), branchId));
  }

  @Post()
  @RequirePermission('shift.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createShiftTemplate',
    summary: 'Create a shift template with advisory opening-hours warnings.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiBody({ type: CreateShiftTemplateBodyDto })
  @ApiCreatedResponse({ type: ShiftTemplateResultDto })
  @problems()
  async create(
    @Req() req: Request,
    @Param('branchId') branchId: string,
  ): Promise<ShiftTemplateResultDto> {
    scopeAccessOf(req, 'shift.manage');
    return guarded(
      this.svc.create(actorOf(req), branchId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Put(':id')
  @RequirePermission('shift.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'putShiftTemplate',
    summary: 'Replace a template using its version; unchanged PUT preserves the version.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiParam(uuidParam('id'))
  @ApiBody({ type: PutShiftTemplateBodyDto })
  @ApiOkResponse({ type: ShiftTemplateResultDto })
  @problems()
  async put(
    @Req() req: Request,
    @Param('branchId') branchId: string,
    @Param('id') id: string,
  ): Promise<ShiftTemplateResultDto> {
    scopeAccessOf(req, 'shift.manage');
    return guarded(
      this.svc.put(actorOf(req), branchId, id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post('suggested')
  @RequirePermission('shift.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'seedSuggestedShiftTemplates',
    summary: 'Create four suggestions only if the branch has no templates.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiCreatedResponse({ type: SuggestedShiftTemplatesDto })
  @ApiOkResponse({
    type: SuggestedShiftTemplatesDto,
    description: 'The branch already has templates; created is empty.',
  })
  @problems()
  async suggested(
    @Req() req: Request,
    @Param('branchId') branchId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuggestedShiftTemplatesDto> {
    scopeAccessOf(req, 'shift.manage');
    const result = await guarded(this.svc.suggested(actorOf(req), branchId, auditContextOf(req)));
    if (result.created.length === 0) res.status(200);
    return result;
  }
}
