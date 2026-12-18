// S13-08c; permissions.md §7.12. Registered before ServicePackagesController so `:id` never shadows
// `imports`. Raw .xlsx body (no multipart): the stream is unread when the handler runs.
import {
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { SameOriginBodyType } from '../../../platform/security/same-origin.guard.js';
import { writeXlsx } from '../../../platform/xlsx/write.js';
import { actorOf } from '../../auth/me-sessions.controller.js';
import { readBoundedBody, XLSX_MEDIA_TYPE } from '../../customer/import/import.service.js';
import { PERMISSION_DENIED, scopeAccessOf } from '../../rbac/permission.guard.js';
import { PackageImportService } from './package-import.service.js';
const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const NOT_FOUND = shared.API_ERROR_CODES.NOT_FOUND;
const idParam = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const importId = (id: string): string => {
  if (!z.uuid().safeParse(id).success) throw new AppException(404, NOT_FOUND);
  return id.toLowerCase();
};

@ApiTags('service-packages')
@RequirePermission('booking.settings')
@Controller('service-packages/imports')
export class PackageImportController {
  constructor(@Inject(PackageImportService) private readonly imports: PackageImportService) {}

  @Get('template')
  @Header('Cache-Control', 'private, no-store, max-age=0')
  @ApiOperation({ operationId: 'getServicePackageImportTemplate' })
  @ApiProduces(XLSX_MEDIA_TYPE)
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  async template(@Req() req: Request): Promise<StreamableFile> {
    if (scopeAccessOf(req, 'booking.settings').scope?.all !== true)
      throw new AppException(403, PERMISSION_DENIED);
    const chunks: Buffer[] = [];
    for await (const chunk of writeXlsx({
      sheetName: 'Gói dịch vụ',
      headers: shared.SERVICE_PACKAGE_IMPORT_HEADERS,
      rows: [],
    }))
      chunks.push(Buffer.from(chunk as Uint8Array));
    return new StreamableFile(new Uint8Array(Buffer.concat(chunks)), {
      type: XLSX_MEDIA_TYPE,
      disposition: 'attachment; filename="mau-nhap-goi-dich-vu.xlsx"',
    });
  }

  @Post()
  @HttpCode(201)
  @SameOriginBodyType(XLSX_MEDIA_TYPE)
  @ApiOperation({
    operationId: 'previewServicePackageImport',
    description: 'Raw .xlsx body (max 5 MiB): stores it and answers the preview; applies nothing.',
  })
  @ApiConsumes(XLSX_MEDIA_TYPE)
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiCreatedResponse({ schema: schema(shared.servicePackageImportPreviewSchema) })
  @ApiProblemResponse(409, 'IMPORT_LIMIT: 20 previews of this spa today.')
  @ApiProblemResponse(422, 'IMPORT_FILE_INVALID; detail is a reason code, never cell text.')
  async preview(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<shared.ServicePackageImportPreview> {
    let bytes: Uint8Array;
    try {
      // Scope `all` is checked before one byte of the body is read (the service re-reads it).
      if (scopeAccessOf(req, 'booking.settings').scope?.all !== true)
        throw new AppException(403, PERMISSION_DENIED);
      bytes = await readBoundedBody(req);
    } catch (error) {
      res.setHeader('Connection', 'close'); // the refused body is not drained
      throw error;
    }
    res.setHeader('Cache-Control', 'no-store');
    return guarded(this.imports.preview(actorOf(req), bytes));
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getServicePackageImport' })
  @ApiParam(idParam)
  @ApiOkResponse({ schema: schema(shared.servicePackageImportStatusSchema) })
  @ApiProblemResponse(404, `Absent, another creator's or another tenant's (${NOT_FOUND}).`)
  async status(
    @Req() req: Request,
    @Param('id') rawId: string,
  ): Promise<shared.ServicePackageImportStatus> {
    return guarded(this.imports.status(actorOf(req), importId(rawId)));
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'confirmServicePackageImport',
    description: 'Applies the creator’s preview in one transaction; a repeat answers the status.',
  })
  @ApiParam(idParam)
  @ApiOkResponse({ schema: schema(shared.servicePackageImportStatusSchema) })
  @ApiProblemResponse(404, `Absent, another creator's or another tenant's (${NOT_FOUND}).`)
  @ApiProblemResponse(409, 'IMPORT_EXPIRED, SERVICE_PACKAGE_NAME_TAKEN or VERSION_CONFLICT.')
  async confirm(
    @Req() req: Request,
    @Param('id') rawId: string,
  ): Promise<shared.ServicePackageImportStatus> {
    return guarded(this.imports.confirm(actorOf(req), importId(rawId)));
  }
}
