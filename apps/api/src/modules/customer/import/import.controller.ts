// S7-14c; US-CUS-12; permissions.md §7.8 item 2. The import template and the upload + preview,
// both behind customer.import (403 without it, before any byte of the body is read). Registered
// before CustomerController so `customers/:id` never shadows `customers/imports`. The upload is
// the raw .xlsx body (no multipart): the JSON and urlencoded parsers ignore its media type, so
// the stream is still unread when the handler runs; the same-origin check still applies.
// S7-14d adds creator-only status and confirmation; confirmation enqueues the batched import runner.
import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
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
import { customerImportTemplate } from './import-template.js';
import { ImportService, readBoundedBody, XLSX_MEDIA_TYPE } from './import.service.js';

class CustomerImportRowErrorDto implements shared.CustomerImportRowErrorItem {
  @ApiProperty({ type: 'integer', minimum: 2, maximum: 1_048_576, description: 'Sheet row.' })
  row!: number;
  @ApiProperty({ enum: [...shared.CUSTOMER_IMPORT_ROW_ERRORS] })
  code!: shared.CustomerImportRowError;
  @ApiPropertyOptional({
    pattern: '^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$',
    description: 'On phone_exists only, always masked; never stored.',
  })
  phoneMasked?: string;
}
class CustomerImportPreviewDto implements shared.CustomerImportPreview {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['previewed'] }) status!: 'previewed';
  @ApiProperty({ type: 'integer', minimum: 0 }) rowCount!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) valid!: number;
  @ApiProperty({ type: 'integer', minimum: 0, description: 'phone_exists + phone_duplicate_file.' })
  duplicate!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) invalid!: number;
  @ApiProperty({
    type: [CustomerImportRowErrorDto],
    maxItems: 500,
    description: 'The first 500 rejected rows, in sheet order.',
  })
  errors!: CustomerImportRowErrorDto[];
  @ApiProperty({ format: 'date-time' }) fileExpiresAt!: string;
}

class CustomerImportStatusErrorDto {
  @ApiProperty({ type: 'integer', minimum: 2, maximum: 1_048_576 }) row!: number;
  @ApiProperty({ enum: [...shared.CUSTOMER_IMPORT_ROW_ERRORS] })
  code!: shared.CustomerImportRowError;
}

class CustomerImportStatusDto implements shared.CustomerImportStatus {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_IMPORT_STATUSES] })
  status!: shared.CustomerImportStatusValue;
  @ApiProperty({ type: 'integer', minimum: 0 }) rowCount!: number;
  @ApiProperty({
    type: 'object',
    required: ['valid', 'duplicate', 'invalid'],
    properties: {
      valid: { type: 'integer', minimum: 0 },
      duplicate: { type: 'integer', minimum: 0 },
      invalid: { type: 'integer', minimum: 0 },
    },
  })
  preview!: { valid: number; duplicate: number; invalid: number };
  @ApiProperty({ type: 'integer', minimum: 0 }) processedRows!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) created!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) duplicate!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) invalid!: number;
  @ApiProperty({ type: [CustomerImportStatusErrorDto], maxItems: 500 })
  errors!: CustomerImportStatusErrorDto[];
  @ApiProperty({ type: 'string', nullable: true }) failureCode!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) confirmedAt!: string | null;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) completedAt!: string | null;
  @ApiProperty({ format: 'date-time' }) fileExpiresAt!: string;
}

const NO_IMPORT = 'Missing customer.import (PERMISSION_DENIED).';
export const FILE_INVALID =
  'IMPORT_FILE_INVALID; detail: content_type, file_too_large (over 5 MiB, declared or streamed), not_xlsx, or a reader reason such as formula@R3C3 (row and column only, never cell text).';
const uuid = z.uuid();
export const importIdParam = (id: string): string => {
  if (!uuid.safeParse(id).success) throw new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
  return id.toLowerCase();
};

@ApiTags('customers')
@Controller('customers/imports')
export class ImportController {
  constructor(@Inject(ImportService) private readonly imports: ImportService) {}

  @Get('template')
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'getCustomerImportTemplate',
    description: 'The .xlsx template: the fixed header row and no data row.',
  })
  @ApiProduces(XLSX_MEDIA_TYPE)
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  async template(@Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const bytes = await customerImportTemplate();
    res.setHeader('Content-Type', XLSX_MEDIA_TYPE);
    res.setHeader('Content-Disposition', 'attachment; filename="mau-nhap-khach.xlsx"');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    return new StreamableFile(bytes);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('customer.import')
  @SameOriginBodyType(XLSX_MEDIA_TYPE)
  @ApiOperation({
    operationId: 'previewCustomerImport',
    description:
      'Uploads one .xlsx file (raw body, at most 5 MiB, the template headers) and answers its preview; nothing is imported until confirmed. Rows whose primary branch is unknown, archived or outside the caller’s customer.import scope are all branch_invalid. At most 20 previews per spa per day. The file is deleted after 7 days.',
  })
  @ApiConsumes(XLSX_MEDIA_TYPE)
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiCreatedResponse({ type: CustomerImportPreviewDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(409, 'IMPORT_LIMIT: 20 previews of this spa today.')
  @ApiProblemResponse(422, FILE_INVALID)
  async preview(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<shared.CustomerImportPreview> {
    const actor = actorOf(req);
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBody(req);
    } catch (error) {
      // The unread rest of a refused body is not waited for: the connection ends with the answer.
      res.setHeader('Connection', 'close');
      throw error;
    }
    res.setHeader('Cache-Control', 'no-store');
    return guarded(this.imports.preview(actor, bytes));
  }

  @Get(':id')
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'getCustomerImport',
    description: 'The creator’s import status and progress.',
  })
  @ApiOkResponse({ type: CustomerImportStatusDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(
    404,
    'The import is absent, belongs to another creator, or is outside this tenant.',
  )
  async status(
    @Req() req: Request,
    @Param('id') rawId: string,
  ): Promise<shared.CustomerImportStatus> {
    return guarded(this.imports.status(actorOf(req), importIdParam(rawId)));
  }

  @Post(':id/confirm')
  @HttpCode(202)
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'confirmCustomerImport',
    description: 'Confirms this creator’s preview and enqueues its idempotent batched import job.',
  })
  @ApiAcceptedResponse({ type: CustomerImportStatusDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(
    404,
    'The import is absent, belongs to another creator, or is outside this tenant.',
  )
  @ApiProblemResponse(409, 'IMPORT_EXPIRED, IMPORT_LIMIT, or IMPORT_IN_PROGRESS.')
  async confirm(
    @Req() req: Request,
    @Param('id') rawId: string,
  ): Promise<shared.CustomerImportStatus> {
    return guarded(this.imports.confirm(actorOf(req), importIdParam(rawId)));
  }
}
