// S25-04d; permissions.md §7.10. Own path segment (`inventory/product-imports`) so
// `GET inventory/products/:id` can never shadow it. Raw .xlsx body (no multipart): the stream is
// unread when the handler runs.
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
import { actorOf } from '../../auth/me-sessions.controller.js';
import { readBoundedBody, XLSX_MEDIA_TYPE } from '../../customer/import/import.service.js';
import { PERMISSION_DENIED, scopeAccessOf } from '../../rbac/permission.guard.js';
import { productImportTemplate } from './product-import-template.js';
import { ProductImportService } from './product-import.service.js';

const schema = (value: z.ZodType) =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io: 'input' }) as unknown as SchemaObject;
const NOT_FOUND = shared.API_ERROR_CODES.NOT_FOUND;
const idParam = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const importId = (id: string): string => {
  if (!z.uuid().safeParse(id).success) throw new AppException(404, NOT_FOUND);
  return id.toLowerCase();
};

@ApiTags('inventory')
@RequirePermission('inventory.manage')
@Controller('inventory/product-imports')
export class ProductImportController {
  constructor(@Inject(ProductImportService) private readonly imports: ProductImportService) {}

  @Get('template')
  @Header('Cache-Control', 'private, no-store, max-age=0')
  @ApiOperation({ operationId: 'getProductImportTemplate' })
  @ApiProduces(XLSX_MEDIA_TYPE)
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  async template(@Req() req: Request): Promise<StreamableFile> {
    if (scopeAccessOf(req, 'inventory.manage').scope?.all !== true)
      throw new AppException(403, PERMISSION_DENIED);
    await this.imports.assertAllowed(actorOf(req));
    return new StreamableFile(await productImportTemplate(), {
      type: XLSX_MEDIA_TYPE,
      disposition: 'attachment; filename="mau-nhap-san-pham-ton-dau-ky.xlsx"',
    });
  }

  @Post()
  @HttpCode(201)
  @SameOriginBodyType(XLSX_MEDIA_TYPE)
  @ApiOperation({
    operationId: 'previewProductImport',
    description: 'Raw .xlsx body (max 5 MiB): stores it and answers the preview; applies nothing.',
  })
  @ApiConsumes(XLSX_MEDIA_TYPE)
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiCreatedResponse({ schema: schema(shared.productImportPreviewSchema) })
  @ApiProblemResponse(403, 'PERMISSION_DENIED or INVENTORY_DISABLED.')
  @ApiProblemResponse(409, 'IMPORT_LIMIT: 20 previews of this spa today.')
  @ApiProblemResponse(422, 'IMPORT_FILE_INVALID; detail is a reason code, never cell text.')
  async preview(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<shared.ProductImportPreview> {
    let bytes: Uint8Array;
    try {
      // Scope `all` is checked before one byte of the body is read (the service re-reads it).
      if (scopeAccessOf(req, 'inventory.manage').scope?.all !== true)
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
  @ApiOperation({ operationId: 'getProductImport' })
  @ApiParam(idParam)
  @ApiOkResponse({ schema: schema(shared.productImportStatusSchema) })
  @ApiProblemResponse(404, `Absent, another creator's or another tenant's (${NOT_FOUND}).`)
  async status(
    @Req() req: Request,
    @Param('id') rawId: string,
  ): Promise<shared.ProductImportStatus> {
    return guarded(this.imports.status(actorOf(req), importId(rawId)));
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'confirmProductImport',
    description:
      'Applies the creator’s preview (products and opening-stock receipts) in one transaction; a repeat answers the status.',
  })
  @ApiParam(idParam)
  @ApiOkResponse({ schema: schema(shared.productImportStatusSchema) })
  @ApiProblemResponse(404, `Absent, another creator's or another tenant's (${NOT_FOUND}).`)
  @ApiProblemResponse(
    409,
    'IMPORT_EXPIRED, IMPORT_ALREADY_APPLIED, VERSION_CONFLICT, PRODUCT_CODE_TAKEN, LOT_EXPIRY_MISMATCH, LOT_COST_MISMATCH or INSUFFICIENT_STOCK.',
  )
  @ApiProblemResponse(422, 'IMPORT_NOTHING_TO_APPLY, PRODUCT_ARCHIVED or WAREHOUSE_ARCHIVED.')
  async confirm(
    @Req() req: Request,
    @Param('id') rawId: string,
  ): Promise<shared.ProductImportStatus> {
    return guarded(this.imports.confirm(actorOf(req), importId(rawId)));
  }
}
