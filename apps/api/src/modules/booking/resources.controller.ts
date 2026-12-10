// S4-05d; US-BKG-02; permissions.md §7.2 item 3. Rooms, beds and machines of a branch: every
// route needs booking.settings and the service checks it covers :branchId (404 otherwise). no-store.
import {
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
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
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { ResourcesService } from './resources.service.js';

const KIND = { enum: [...shared.BOOKING_RESOURCE_KIND_CODES] };
const CAPACITY = { type: 'integer', minimum: 1, maximum: 20 } as const;
type Res = shared.BookingResource;
export class BookingResourceDto implements Res {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ minLength: 1, maxLength: 100 }) name!: string;
  @ApiProperty(KIND) kind!: Res['kind'];
  @ApiProperty(CAPACITY) capacity!: number;
  @ApiProperty({ enum: [...shared.BOOKING_CONFIG_STATUS_CODES] }) status!: Res['status'];
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}
export class BookingResourceListDto {
  @ApiProperty({ type: [BookingResourceDto], maxItems: 200 }) items!: BookingResourceDto[];
}
export class CreateBookingResourceBodyDto implements shared.ResourceCreateBody {
  @ApiProperty({ minLength: 1, maxLength: 100, description: 'Unique among active, any case.' })
  name!: string;
  @ApiProperty(KIND) kind!: Res['kind'];
  @ApiProperty({ ...CAPACITY, required: false }) capacity?: number;
}
/** All fields optional but `version`; at least one other field (shared resourceUpdateSchema). */
export class UpdateBookingResourceBodyDto {
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Version last read.' }) version!: number;
  @ApiProperty({ required: false, minLength: 1, maxLength: 100 }) name?: string;
  @ApiProperty({ ...KIND, required: false, description: 'A change while in use: 409.' })
  kind?: Res['kind'];
  @ApiProperty({ ...CAPACITY, required: false }) capacity?: number;
  @ApiProperty({
    enum: [...shared.BOOKING_CONFIG_STATUS_CODES],
    required: false,
    description: 'archived while in use: 409; active restores (cap and name re-checked).',
  })
  status?: Res['status'];
}

export class SetBookingResourceCountsBodyDto implements shared.ResourceBulkBody {
  @ApiProperty({
    type: 'object',
    minProperties: 1,
    additionalProperties: false,
    properties: {
      room: { type: 'integer', minimum: 0, maximum: 100 },
      bed: { type: 'integer', minimum: 0, maximum: 100 },
      machine: { type: 'integer', minimum: 0, maximum: 100 },
    },
    description: 'Target active count per kind; at least one kind.',
  })
  counts!: { room?: number; bed?: number; machine?: number };
}

const uuidParam = (name: string) => ({ name, schema: { type: 'string', format: 'uuid' } }) as const;
const C = shared.BOOKING_CONFIG_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const NO_SETTINGS = 'Missing booking.settings (PERMISSION_DENIED).';
const MISSING = `Branch archived or not covered, another tenant's or malformed, or no such resource (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const LIMIT = `${shared.BOOKING_RESOURCE_MAX_PER_BRANCH} active resources already (${C.RESOURCE_LIMIT_REACHED})`;
const TAKEN = `an active resource of the branch with that name in any case exists (${C.RESOURCE_NAME_TAKEN})`;

@ApiTags('booking')
@Controller('branches/:branchId/resources')
export class ResourcesController {
  constructor(@Inject(ResourcesService) private readonly svc: ResourcesService) {}

  @Get()
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listBranchResources', summary: 'By kind, name, id.' })
  @ApiParam(uuidParam('branchId'))
  @ApiQuery({ name: 'includeArchived', required: false, enum: ['true', 'false'] })
  @ApiOkResponse({ type: BookingResourceListDto })
  @ApiProblemResponse(
    400,
    `includeArchived not true/false (${shared.API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  async list(
    @Req() req: Request,
    @Param('branchId') branchId: string,
    @Query('includeArchived') includeArchived: unknown,
  ) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.list(actorOf(req), branchId, includeArchived));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createBranchResource' })
  @ApiParam(uuidParam('branchId'))
  @ApiBody({ type: CreateBookingResourceBodyDto })
  @ApiCreatedResponse({ type: BookingResourceDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(409, `${LIMIT}, or ${TAKEN}.`)
  async create(@Req() req: Request, @Param('branchId') branchId: string): Promise<Res> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(
      this.svc.create(actorOf(req), branchId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post('bulk')
  @HttpCode(201)
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'setBranchResourceCounts',
    summary: 'Set the active count per kind: creates missing, archives surplus (idempotent).',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiBody({ type: SetBookingResourceCountsBodyDto })
  @ApiCreatedResponse({ type: BookingResourceListDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `${LIMIT} after the change, or ${TAKEN}, or too few unused resources to archive (${C.RESOURCE_IN_USE}).`,
  )
  async setCounts(@Req() req: Request, @Param('branchId') branchId: string) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(
      this.svc.setCounts(actorOf(req), branchId, req.body as unknown, auditContextOf(req)),
    );
  }

  @Patch(':resourceId')
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateBranchResource',
    summary: 'Optimistic `version`; (un)archive.',
  })
  @ApiParam(uuidParam('branchId'))
  @ApiParam(uuidParam('resourceId'))
  @ApiBody({ type: UpdateBookingResourceBodyDto })
  @ApiOkResponse({ type: BookingResourceDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `Stale version (${C.VERSION_CONFLICT}); archive or kind change while future appointments or live holds use it (${C.RESOURCE_IN_USE}); restore: ${LIMIT} or ${TAKEN}.`,
  )
  async update(
    @Req() req: Request,
    @Param('branchId') branchId: string,
    @Param('resourceId') resourceId: string,
  ): Promise<Res> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(
      this.svc.update(actorOf(req), branchId, resourceId, req.body as unknown, auditContextOf(req)),
    );
  }
}
