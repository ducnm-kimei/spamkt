import { Controller, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiTags, type SchemaObject } from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { guarded } from '../../platform/http/request.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { PortalAssetsService } from './portal-assets.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
@ApiTags('portal-settings')
@Controller('portal-settings')
export class PortalAssetsController {
  constructor(@Inject(PortalAssetsService) private readonly svc: PortalAssetsService) {}

  @Post('asset-uploads')
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @ApiOperation({ operationId: 'createPortalAssetUpload' })
  @ApiBody({ schema: schema(shared.portalAssetUploadRequestSchema) })
  @ApiOkResponse({ schema: schema(shared.portalAssetUploadSchema) })
  createUpload(@Req() req: Request) {
    return guarded(this.svc.createUpload(actorOf(req), req.body as unknown));
  }

  @Post('assets')
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @ApiOperation({ operationId: 'associatePortalAsset' })
  @ApiBody({ schema: schema(shared.portalAssetAssociateSchema) })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  associate(@Req() req: Request) {
    return guarded(this.svc.associate(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Post('assets/remove')
  @RequirePermission('portal.settings')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @ApiOperation({ operationId: 'removePortalAsset' })
  @ApiBody({ schema: schema(shared.portalAssetRemoveSchema) })
  @ApiOkResponse({ schema: schema(shared.portalSettingsViewSchema) })
  remove(@Req() req: Request) {
    return guarded(this.svc.remove(actorOf(req), req.body as unknown, auditContextOf(req)));
  }
}
