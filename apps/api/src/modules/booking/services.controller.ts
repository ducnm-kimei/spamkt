// S4-05c; US-BKG-01; permissions.md §7.2 item 3. Service catalogue and per-branch services.
// Reads take one of three permissions, so they are @Authenticated and the service checks them
// (403); writes are gated by booking.settings, and the service re-reads permissions and scope
// (catalogue writes: `all`; per-branch: the branch covered). no-store.
import {
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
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
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { type BranchServiceItem, ServicesService } from './services.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const KIND = { enum: [...shared.BOOKING_RESOURCE_KIND_CODES], nullable: true };
const DURATION = {
  type: 'integer',
  minimum: 5,
  maximum: 600,
  description: 'Minutes, a multiple of 5.',
} as const;
const CLEANUP = { type: 'integer', minimum: 0, maximum: 120 } as const;
const INT = { type: 'integer' } as const;
type Svc = shared.BookingService;
export class BookingServiceDto implements Svc {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ minLength: 1, maxLength: 120 }) name!: string;
  @ApiProperty({ type: String, minLength: 1, maxLength: 60, nullable: true }) category!:
    string | null;
  @ApiProperty({ type: String, maxLength: 500, nullable: true }) description!: string | null;
  @ApiProperty(DURATION) durationMinutes!: number;
  @ApiProperty(CLEANUP) cleanupMinutes!: number;
  @ApiProperty({ ...INT, minimum: 0, nullable: true }) priceVnd!: number | null;
  @ApiProperty() requiresDoctor!: boolean;
  @ApiProperty(KIND) resourceKind!: Svc['resourceKind'];
  @ApiProperty(INT) sortOrder!: number;
  @ApiProperty({
    type: String,
    nullable: true,
    format: 'uri',
    description: 'Short-lived signed read URL of the image; null without an image.',
  })
  imageUrl!: string | null;
  @ApiProperty() hasImage!: boolean;
  @ApiProperty({ enum: [...shared.BOOKING_CONFIG_STATUS_CODES] }) status!: Svc['status'];
  @ApiProperty({ ...INT, minimum: 1 }) version!: number;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class BookingServiceListDto {
  @ApiProperty({ type: [BookingServiceDto], maxItems: shared.BOOKING_SERVICE_MAX })
  items!: BookingServiceDto[];
}
export class CreateBookingServiceBodyDto implements shared.ServiceCreateBody {
  @ApiProperty({ minLength: 1, maxLength: 120, description: 'Unique among active, any case.' })
  name!: string;
  @ApiProperty({ type: String, required: false, nullable: true, maxLength: 60 }) category?:
    string | null;
  @ApiProperty({ type: String, required: false, nullable: true, maxLength: 500 })
  description?: string | null;
  @ApiProperty(DURATION) durationMinutes!: number;
  @ApiProperty({ ...CLEANUP, required: false }) cleanupMinutes?: number;
  @ApiProperty({ ...INT, minimum: 0, required: false, nullable: true }) priceVnd?: number | null;
  @ApiProperty({ required: false }) requiresDoctor?: boolean;
  @ApiProperty({ ...KIND, required: false }) resourceKind?: Svc['resourceKind'];
  @ApiProperty({ ...INT, required: false }) sortOrder?: number;
}
/** All fields optional but `version`; at least one other field (shared serviceUpdateSchema). */
export class UpdateBookingServiceBodyDto {
  @ApiProperty({ ...INT, minimum: 1, description: 'Version last read.' }) version!: number;
  @ApiProperty({ required: false, minLength: 1, maxLength: 120 }) name?: string;
  @ApiProperty({ type: String, required: false, nullable: true, maxLength: 60 })
  category?: string | null;
  @ApiProperty({ type: String, required: false, nullable: true, maxLength: 500 })
  description?: string | null;
  @ApiProperty({ ...DURATION, required: false }) durationMinutes?: number;
  @ApiProperty({ ...CLEANUP, required: false }) cleanupMinutes?: number;
  @ApiProperty({ ...INT, minimum: 0, required: false, nullable: true }) priceVnd?: number | null;
  @ApiProperty({ required: false, description: 'false -> true: 422 while a non-doctor holds it.' })
  requiresDoctor?: boolean;
  @ApiProperty({ ...KIND, required: false }) resourceKind?: Svc['resourceKind'];
  @ApiProperty({ ...INT, required: false }) sortOrder?: number;
  @ApiProperty({
    enum: [...shared.BOOKING_CONFIG_STATUS_CODES],
    required: false,
    description: 'active restores (cap and name re-checked).',
  })
  status?: Svc['status'];
}
export class BranchServiceItemDto implements BranchServiceItem {
  @ApiProperty({ type: BookingServiceDto }) service!: BookingServiceDto;
  @ApiProperty({ description: 'false: not offered at the branch (no row, or disabled).' })
  enabled!: boolean;
  @ApiProperty({ ...DURATION, nullable: true, description: 'Override; null: the service value.' })
  durationMinutes!: number | null;
  @ApiProperty({ ...CLEANUP, nullable: true }) cleanupMinutes!: number | null;
  @ApiProperty(DURATION) effectiveDurationMinutes!: number;
  @ApiProperty(CLEANUP) effectiveCleanupMinutes!: number;
}
export class BranchServiceListDto {
  @ApiProperty({ type: [BranchServiceItemDto], maxItems: shared.BOOKING_SERVICE_MAX })
  items!: BranchServiceItemDto[];
}
export class PutBranchServiceBodyDto implements shared.BranchServiceUpsertBody {
  @ApiProperty() enabled!: boolean;
  @ApiProperty({ ...DURATION, required: false, nullable: true }) durationMinutes?: number | null;
  @ApiProperty({ ...CLEANUP, required: false, nullable: true }) cleanupMinutes?: number | null;
}
export class BranchServiceDto implements shared.BranchService {
  @ApiProperty({ format: 'uuid' }) serviceId!: string;
  @ApiProperty() enabled!: boolean;
  @ApiProperty({ ...DURATION, nullable: true }) durationMinutes!: number | null;
  @ApiProperty({ ...CLEANUP, nullable: true }) cleanupMinutes!: number | null;
}
export const BOOKING_SERVICE_MODELS = {
  BookingServiceDto,
  BookingServiceListDto,
  CreateBookingServiceBodyDto,
  UpdateBookingServiceBodyDto,
  BranchServiceItemDto,
  BranchServiceListDto,
  PutBranchServiceBodyDto,
  BranchServiceDto,
};

const uuidParam = (name: string) => ({ name, schema: { type: 'string', format: 'uuid' } }) as const;
const C = shared.BOOKING_CONFIG_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const NO_READ =
  'None of booking.settings, appointment.view, appointment.create (PERMISSION_DENIED).';
const NO_ALL = 'Missing booking.settings with scope all (PERMISSION_DENIED).';
const NO_SETTINGS = 'Missing booking.settings (PERMISSION_DENIED).';
const MISSING = `Missing, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const OUT_BRANCH = `Branch archived or not covered, or ${MISSING}`;
const LIMIT = `${shared.BOOKING_SERVICE_MAX} active services already (${C.SERVICE_LIMIT_REACHED})`;
const TAKEN = `an active service with that name in any case exists (${C.SERVICE_NAME_TAKEN})`;

@ApiTags('booking')
@Controller()
export class ServicesController {
  constructor(@Inject(ServicesService) private readonly svc: ServicesService) {}

  @Get('services')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listServices', summary: 'By sortOrder, name, id.' })
  @ApiQuery({ name: 'includeArchived', required: false, enum: ['true', 'false'] })
  @ApiOkResponse({ type: BookingServiceListDto })
  @ApiProblemResponse(
    400,
    `includeArchived not true/false (${shared.API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_READ)
  async list(@Req() req: Request, @Query('includeArchived') includeArchived: unknown) {
    return guarded(this.svc.list(actorOf(req), includeArchived));
  }

  @Post('services')
  @HttpCode(201)
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createService' })
  @ApiBody({ type: CreateBookingServiceBodyDto })
  @ApiCreatedResponse({ type: BookingServiceDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ALL)
  @ApiProblemResponse(409, `${LIMIT}, or ${TAKEN}.`)
  async create(@Req() req: Request): Promise<Svc> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  // Before `services/:id/...`, so `image-uploads` is never read as an id.
  @Post('services/image-uploads')
  @HttpCode(200)
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createServiceImageUpload' })
  @ApiBody({ schema: schema(shared.catalogImageUploadRequestSchema) })
  @ApiOkResponse({ schema: schema(shared.portalAssetUploadSchema) })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ALL)
  async createImageUpload(@Req() req: Request) {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.createImageUpload(actorOf(req), req.body as unknown));
  }

  @Post('services/:id/image')
  @HttpCode(200)
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'associateServiceImage' })
  @ApiParam(uuidParam('id'))
  @ApiBody({ schema: schema(shared.serviceImageAssociateSchema) })
  @ApiOkResponse({ type: BookingServiceDto })
  @ApiProblemResponse(
    400,
    `${BAD} Or an upload key that is not this tenant's (${C.SERVICE_IMAGE_INVALID}).`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ALL)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `Stale version (${C.VERSION_CONFLICT}), archived (${C.SERVICE_ARCHIVED}), or nothing was uploaded (${C.SERVICE_IMAGE_NOT_UPLOADED}).`,
  )
  @ApiProblemResponse(422, `Not a usable image (${C.SERVICE_IMAGE_INVALID}).`)
  async associateImage(@Req() req: Request, @Param('id') id: string): Promise<Svc> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(
      this.svc.associateImage(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post('services/:id/image/remove')
  @HttpCode(200)
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'removeServiceImage' })
  @ApiParam(uuidParam('id'))
  @ApiBody({ schema: schema(shared.serviceImageRemoveSchema) })
  @ApiOkResponse({ type: BookingServiceDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ALL)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `Stale version (${C.VERSION_CONFLICT}) or archived (${C.SERVICE_ARCHIVED}).`,
  )
  async removeImage(@Req() req: Request, @Param('id') id: string): Promise<Svc> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(
      this.svc.removeImage(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Patch('services/:id')
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateService', summary: 'Optimistic `version`; (un)archive.' })
  @ApiParam(uuidParam('id'))
  @ApiBody({ type: UpdateBookingServiceBodyDto })
  @ApiOkResponse({ type: BookingServiceDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_ALL)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(409, `Stale version (${C.VERSION_CONFLICT}); restore: ${LIMIT} or ${TAKEN}.`)
  @ApiProblemResponse(
    422,
    `requiresDoctor while a non-doctor holds it (${C.PERFORMER_NOT_QUALIFIED}).`,
  )
  async update(@Req() req: Request, @Param('id') id: string): Promise<Svc> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(this.svc.update(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Get('branches/:branchId/services')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listBranchServices', summary: 'Active services at a branch.' })
  @ApiParam(uuidParam('branchId'))
  @ApiOkResponse({ type: BranchServiceListDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_READ)
  @ApiProblemResponse(404, OUT_BRANCH)
  async listAtBranch(@Req() req: Request, @Param('branchId') branchId: string) {
    return guarded(this.svc.listAtBranch(actorOf(req), branchId));
  }

  @Put('branches/:branchId/services/:serviceId')
  @RequirePermission('booking.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'putBranchService', summary: 'Replace (last write wins).' })
  @ApiParam(uuidParam('branchId'))
  @ApiParam(uuidParam('serviceId'))
  @ApiBody({ type: PutBranchServiceBodyDto })
  @ApiOkResponse({ type: BranchServiceDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SETTINGS)
  @ApiProblemResponse(404, `${OUT_BRANCH} Also a missing service.`)
  @ApiProblemResponse(409, `Enabling an archived service (${C.SERVICE_ARCHIVED}).`)
  async putAtBranch(
    @Req() req: Request,
    @Param('branchId') branchId: string,
    @Param('serviceId') serviceId: string,
  ): Promise<shared.BranchService> {
    scopeAccessOf(req, 'booking.settings');
    return guarded(
      this.svc.putAtBranch(
        actorOf(req),
        branchId,
        serviceId,
        req.body as unknown,
        auditContextOf(req),
      ),
    );
  }
}
