// S13-08b; permissions.md §7.12. booking.settings (scope `all` re-read in the service).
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
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { ServicePackagesService } from './service-packages.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const C = shared.SERVICE_PACKAGE_ERROR_CODES;
const uuidParam = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const MISSING = `Missing, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const ARCHIVED = `The package is archived (${C.SERVICE_PACKAGE_ARCHIVED}).`;
const SERVICE_INVALID = `A service is missing or not active (${C.SERVICE_PACKAGE_SERVICE_INVALID}).`;
const STALE = `Stale version (${C.VERSION_CONFLICT}).`;

@ApiTags('service-packages')
@RequirePermission('booking.settings')
@Controller('service-packages')
export class ServicePackagesController {
  constructor(@Inject(ServicePackagesService) private readonly packages: ServicePackagesService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listServicePackages', summary: 'Active first, then archived.' })
  @ApiQuery({ name: 'includeArchived', required: false, enum: ['true', 'false'] })
  @ApiOkResponse({ schema: schema(shared.servicePackageListSchema) })
  @ApiProblemResponse(
    400,
    `includeArchived not true/false (${shared.API_ERROR_CODES.BAD_REQUEST}).`,
  )
  list(@Req() req: Request, @Query('includeArchived') includeArchived: unknown) {
    return guarded(this.packages.list(actorOf(req), includeArchived));
  }
  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createServicePackage' })
  @ApiBody({ schema: schema(shared.servicePackageCreateSchema) })
  @ApiCreatedResponse({ schema: schema(shared.servicePackageSchema) })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(
    409,
    `${shared.SERVICE_PACKAGE_MAX} active packages (${C.SERVICE_PACKAGE_LIMIT_REACHED}), or the name is taken (${C.SERVICE_PACKAGE_NAME_TAKEN}).`,
  )
  @ApiProblemResponse(422, SERVICE_INVALID)
  create(@Req() req: Request) {
    return guarded(this.packages.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  // Before the `:id` routes, so `image-uploads` is never read as an id.
  @Post('image-uploads')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @ApiOperation({ operationId: 'createServicePackageImageUpload' })
  @ApiBody({ schema: schema(shared.servicePackageImageUploadRequestSchema) })
  @ApiOkResponse({ schema: schema(shared.portalAssetUploadSchema) })
  @ApiProblemResponse(400, BAD)
  createImageUpload(@Req() req: Request) {
    return guarded(this.packages.createImageUpload(actorOf(req), req.body as unknown));
  }
  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'updateServicePackage' })
  @ApiParam(uuidParam)
  @ApiBody({ schema: schema(shared.servicePackageUpdateSchema) })
  @ApiOkResponse({ schema: schema(shared.servicePackageSchema) })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `${STALE} ${ARCHIVED} Restore: ${C.SERVICE_PACKAGE_LIMIT_REACHED} or ${C.SERVICE_PACKAGE_NAME_TAKEN}.`,
  )
  @ApiProblemResponse(422, SERVICE_INVALID)
  update(@Req() req: Request, @Param('id') id: string) {
    return guarded(
      this.packages.update(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }
  @Post(':id/image')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @ApiOperation({ operationId: 'associateServicePackageImage' })
  @ApiParam(uuidParam)
  @ApiBody({ schema: schema(shared.servicePackageImageAssociateSchema) })
  @ApiOkResponse({ schema: schema(shared.servicePackageSchema) })
  @ApiProblemResponse(
    400,
    `${BAD} Or an upload key that is not this tenant's (${C.SERVICE_PACKAGE_IMAGE_INVALID}).`,
  )
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(
    409,
    `${STALE} ${ARCHIVED} Or nothing was uploaded (${C.SERVICE_PACKAGE_IMAGE_NOT_UPLOADED}).`,
  )
  @ApiProblemResponse(422, `Not a usable image (${C.SERVICE_PACKAGE_IMAGE_INVALID}).`)
  associateImage(@Req() req: Request, @Param('id') id: string) {
    return guarded(
      this.packages.associateImage(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }
  @Post(':id/image/remove')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @ApiOperation({ operationId: 'removeServicePackageImage' })
  @ApiParam(uuidParam)
  @ApiBody({ schema: schema(shared.servicePackageImageRemoveSchema) })
  @ApiOkResponse({ schema: schema(shared.servicePackageSchema) })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(404, MISSING)
  @ApiProblemResponse(409, `${STALE} ${ARCHIVED}`)
  removeImage(@Req() req: Request, @Param('id') id: string) {
    return guarded(
      this.packages.removeImage(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }
}
