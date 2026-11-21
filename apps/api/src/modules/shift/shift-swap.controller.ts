import {
  applyDecorators,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { ShiftSwapService } from './shift-swap.service.js';

class CreateShiftSwapDto {
  @ApiProperty({ format: 'date' }) sourceWorkDate!: string;
  @ApiProperty({ format: 'date' }) targetWorkDate!: string;
  @ApiProperty({ format: 'uuid' }) targetTemplateId!: string;
  @ApiPropertyOptional({ maxLength: 500 }) reason?: string;
}
class DecisionDto {
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}
class RejectDto extends DecisionDto {
  @ApiProperty({ minLength: 1, maxLength: 200 }) reason!: string;
}
class SwapItemDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty({ format: 'date' }) sourceWorkDate!: string;
  @ApiProperty({ format: 'date' }) targetWorkDate!: string;
  @ApiProperty({ format: 'uuid' }) targetTemplateId!: string;
  @ApiProperty({ nullable: true }) reason!: string | null;
  @ApiProperty({ enum: ['pending', 'approved', 'rejected', 'cancelled'] }) status!: string;
  @ApiProperty({ nullable: true }) decidedBy!: string | null;
  @ApiProperty({ nullable: true }) decidedAt!: string | null;
  @ApiProperty({ nullable: true }) decisionReason!: string | null;
  @ApiProperty({ type: 'integer' }) version!: number;
}
class SwapResultDto {
  @ApiProperty({ type: SwapItemDto }) request!: SwapItemDto;
  @ApiProperty({ type: [String], maxItems: 200 }) affectedAppointmentIds!: string[];
}
const problems = () =>
  applyDecorators(
    ApiProblemResponse(400, 'Invalid body or date.'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, 'Missing shift permission.'),
    ApiProblemResponse(404, 'Outside scope or tenant.'),
    ApiProblemResponse(
      409,
      'SHIFT_OVERLAP, SWAP_ALREADY_PENDING, VERSION_CONFLICT or INVALID_TRANSITION.',
    ),
    ApiProblemResponse(
      422,
      'SWAP_SOURCE_EMPTY, TEMPLATE_ARCHIVED, PERFORMER_NOT_ELIGIBLE or SWAP_DATE_IN_PAST.',
    ),
  );

@ApiTags('shift')
@Controller('branches/:branchId/shift-swaps')
export class ShiftSwapController {
  constructor(@Inject(ShiftSwapService) private readonly service: ShiftSwapService) {}

  @Post()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createShiftSwapRequest' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiBody({ type: CreateShiftSwapDto })
  @ApiCreatedResponse({ type: SwapItemDto })
  @problems()
  create(@Req() req: Request, @Param('branchId') branchId: string) {
    return guarded(
      this.service.create(actorOf(req), branchId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listShiftSwapRequests' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiQuery({ name: 'from', type: String, format: 'date' })
  @ApiQuery({ name: 'to', type: String, format: 'date' })
  @ApiQuery({
    name: 'status',
    enum: ['pending', 'approved', 'rejected', 'cancelled'],
    required: false,
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: { items: { type: 'array', items: { $ref: '#/components/schemas/SwapItemDto' } } },
    },
  })
  @problems()
  list(@Req() req: Request, @Param('branchId') branchId: string) {
    return guarded(this.service.list(actorOf(req), branchId, req.query as unknown));
  }

  @Post(':id/cancel')
  @Authenticated()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'cancelShiftSwapRequest' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: DecisionDto })
  @ApiOkResponse({ type: SwapItemDto })
  @problems()
  cancel(@Req() req: Request, @Param('branchId') branchId: string, @Param('id') id: string) {
    return guarded(
      this.service.cancel(actorOf(req), branchId, id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Get(':id')
  @RequirePermission('shift.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getShiftSwapRequest' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ type: SwapResultDto })
  @problems()
  detail(@Req() req: Request, @Param('branchId') branchId: string, @Param('id') id: string) {
    scopeAccessOf(req, 'shift.manage');
    return guarded(this.service.detail(actorOf(req), branchId, id));
  }

  @Post(':id/approve')
  @RequirePermission('shift.manage')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'approveShiftSwapRequest' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: DecisionDto })
  @ApiOkResponse({ type: SwapResultDto })
  @problems()
  approve(@Req() req: Request, @Param('branchId') branchId: string, @Param('id') id: string) {
    scopeAccessOf(req, 'shift.manage');
    return guarded(
      this.service.approve(actorOf(req), branchId, id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/reject')
  @RequirePermission('shift.manage')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'rejectShiftSwapRequest' })
  @ApiParam({ name: 'branchId', format: 'uuid' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiBody({ type: RejectDto })
  @ApiOkResponse({ type: SwapResultDto })
  @problems()
  reject(@Req() req: Request, @Param('branchId') branchId: string, @Param('id') id: string) {
    scopeAccessOf(req, 'shift.manage');
    return guarded(
      this.service.reject(actorOf(req), branchId, id, req.body as unknown, auditContextOf(req)),
    );
  }
}
