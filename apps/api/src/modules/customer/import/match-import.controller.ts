// Match import (customer-import-match-spec.md §8; Q-66): fills customers that already exist from the
// spa's own list. Same guard, upload rules and limits as ImportController; every import is visible
// to its creator only. Registered before CustomerController so `customers/:id` never shadows it.
import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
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
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request, Response } from 'express';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { SameOriginBodyType } from '../../../platform/security/same-origin.guard.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { FILE_INVALID, importIdParam } from './import.controller.js';
import { customerMatchTemplate } from './import-template.js';
import { readBoundedBody, XLSX_MEDIA_TYPE } from './import.service.js';
import { MatchImportService } from './match-import.service.js';

const integer = { type: 'integer', minimum: 0 } as const;
const countsBy = (keys: readonly string[], description: string) => ({
  type: 'object' as const,
  properties: Object.fromEntries(keys.map((key) => [key, integer])),
  description,
});

class MatchImportSegmentDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid', description: 'The Zalo account that looks phones up.' })
  channelAccountId!: string;
  @ApiProperty({ enum: [...shared.SEGMENT_UPLOAD_LOOKUP_STATUSES] })
  lookupStatus!: shared.SegmentUploadLookupStatus;
}
class MatchRowDecisionDto {
  @ApiProperty({ enum: ['merge', 'create', 'lookup'] }) action!: 'merge' | 'create' | 'lookup';
  @ApiPropertyOptional({ type: String, format: 'uuid', description: 'merge: one candidate.' })
  customerId?: string;
}
class CustomerMatchCandidateDto implements shared.CustomerMatchCandidate {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true }) alias!: string | null;
  @ApiProperty({ type: String, nullable: true }) fullName!: string | null;
  @ApiProperty({ type: String, nullable: true }) zaloName!: string | null;
  @ApiProperty({ type: String, nullable: true }) code!: string | null;
}
class CustomerMatchImportDto implements shared.CustomerMatchImport {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_IMPORT_STATUSES] })
  status!: shared.CustomerImportStatusValue;
  @ApiProperty(integer) rowCount!: number;
  @ApiProperty(integer) processedRows!: number;
  @ApiProperty({ ...integer, description: 'Rows matched to a customer.' }) matched!: number;
  @ApiProperty({ ...integer, description: 'Matched rows already written to their customer.' })
  applied!: number;
  @ApiProperty(integer) unmatched!: number;
  @ApiProperty(countsBy(shared.CUSTOMER_MATCH_KINDS, 'Matched rows by evidence; absent when 0.'))
  matchedBy!: shared.CustomerMatchImport['matchedBy'];
  @ApiProperty(countsBy(shared.CUSTOMER_MATCH_REASONS, 'Unmatched rows by reason; absent when 0.'))
  reasons!: shared.CustomerMatchImport['reasons'];
  @ApiProperty({ type: 'string', nullable: true }) failureCode!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) completedAt!: string | null;
  @ApiProperty({ format: 'date-time' }) fileExpiresAt!: string;
  @ApiProperty({ description: 'False once the uploaded file is deleted (7 days).' })
  fileAvailable!: boolean;
  @ApiProperty({ type: MatchImportSegmentDto, nullable: true })
  segment!: shared.CustomerMatchImport['segment'];
}

class CustomerMatchCustomerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    type: 'string',
    nullable: true,
    description: 'Null without customer.view; phones inside masked without customer.phone.full.',
  })
  name!: string | null;
}
class CustomerMatchRowDto implements shared.CustomerMatchRow {
  @ApiProperty({ type: 'integer', minimum: 2, description: 'Sheet row.' }) row!: number;
  @ApiProperty({ enum: [...shared.CUSTOMER_MATCH_OUTCOMES] }) outcome!: shared.CustomerMatchOutcome;
  @ApiProperty({ enum: [...shared.CUSTOMER_MATCH_KINDS], nullable: true, type: 'string' })
  matchedBy!: shared.CustomerMatchKind | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_MATCH_REASONS], nullable: true, type: 'string' })
  reason!: shared.CustomerMatchReason | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'From the file; null once deleted.' })
  code!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) name!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'Always masked.' })
  phoneMasked!: string | null;
  @ApiProperty({
    type: CustomerMatchCustomerDto,
    nullable: true,
    description: 'The matched customer, or the suggested one of an unmatched row.',
  })
  customer!: CustomerMatchCustomerDto | null;
  @ApiProperty({ type: String, nullable: true, description: 'needs_review: the Zalo name found.' })
  zaloName!: string | null;
  @ApiProperty({
    type: [CustomerMatchCandidateDto],
    maxItems: shared.CUSTOMER_MATCH_CANDIDATES_MAX,
    description: 'needs_review: who it may be; names only with customer.view.',
  })
  candidates!: CustomerMatchCandidateDto[];
  @ApiProperty({ enum: [...shared.CUSTOMER_MATCH_FIELDS], isArray: true })
  filled!: shared.CustomerMatchField[];
  @ApiProperty({ enum: [...shared.CUSTOMER_MATCH_FIELDS], isArray: true })
  kept!: shared.CustomerMatchField[];
  @ApiProperty({ enum: [...shared.CUSTOMER_MATCH_WARNINGS], nullable: true, type: 'string' })
  warning!: shared.CustomerMatchWarning | null;
}
class CustomerMatchRowsDto implements shared.CustomerMatchRows {
  @ApiProperty({ type: [CustomerMatchRowDto], maxItems: shared.CUSTOMER_MATCH_PAGE_SIZE })
  items!: CustomerMatchRowDto[];
  @ApiProperty({ type: 'integer', nullable: true }) nextCursor!: number | null;
}

const NO_IMPORT = 'Missing customer.import at all (PERMISSION_DENIED).';
const NOT_FOUND = 'Absent, created by someone else, or of another spa.';
const NO_STORE = 'private, no-store, max-age=0';
const FILE_NAMES = {
  matched: 'khach-da-ghep.xlsx',
  unmatched: 'khach-chua-ghep.xlsx',
} as const;

function xlsxFile(res: Response, name: string, bytes: Uint8Array): StreamableFile {
  res.setHeader('Content-Type', XLSX_MEDIA_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', NO_STORE);
  return new StreamableFile(bytes);
}

@ApiTags('customers')
@Controller('customers/match-imports')
export class MatchImportController {
  constructor(@Inject(MatchImportService) private readonly imports: MatchImportService) {}

  @Get('template')
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'getCustomerMatchTemplate',
    description: 'The .xlsx template of a match import: the fixed header row and no data row.',
  })
  @ApiProduces(XLSX_MEDIA_TYPE)
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  async template(@Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    return xlsxFile(res, 'mau-ghep-khach.xlsx', await customerMatchTemplate());
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('customer.import')
  @SameOriginBodyType(XLSX_MEDIA_TYPE)
  @ApiOperation({
    operationId: 'previewCustomerMatchImport',
    description:
      'Uploads one .xlsx file (raw body, at most 5 MiB, the template headers) and matches each row to an existing customer by phone, code or a unique name. No customer changes until confirmed, and no customer is ever created. Shares the 20 previews per spa per day of customer imports. The file is deleted after 7 days.',
  })
  @ApiConsumes(XLSX_MEDIA_TYPE)
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiCreatedResponse({ type: CustomerMatchImportDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(409, 'IMPORT_LIMIT: 20 previews of this spa today.')
  @ApiProblemResponse(422, FILE_INVALID)
  async preview(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<shared.CustomerMatchImport> {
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
    operationId: 'getCustomerMatchImport',
    description: 'The creator’s match import: status, progress and counts.',
  })
  @ApiOkResponse({ type: CustomerMatchImportDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(404, NOT_FOUND)
  async status(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerMatchImport> {
    return guarded(this.imports.status(actorOf(req), importIdParam(id)));
  }

  @Post(':id/confirm')
  @HttpCode(202)
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'confirmCustomerMatchImport',
    description:
      'Starts filling the empty fields of the matched customers; a stored value is never replaced. Repeating it is a no-op.',
  })
  @ApiAcceptedResponse({ type: CustomerMatchImportDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, 'IMPORT_EXPIRED, IMPORT_LIMIT, or IMPORT_IN_PROGRESS.')
  async confirm(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerMatchImport> {
    return guarded(this.imports.confirm(actorOf(req), importIdParam(id)));
  }

  @Get(':id/rows')
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'listCustomerMatchRows',
    description: 'Matched or unmatched rows in sheet order, 50 per page.',
  })
  @ApiQuery({ name: 'outcome', enum: [...shared.CUSTOMER_MATCH_OUTCOMES] })
  @ApiQuery({ name: 'reason', enum: [...shared.CUSTOMER_MATCH_REASONS], required: false })
  @ApiQuery({ name: 'matchedBy', enum: [...shared.CUSTOMER_MATCH_KINDS], required: false })
  @ApiQuery({ name: 'cursor', type: 'integer', required: false, description: 'nextCursor.' })
  @ApiOkResponse({ type: CustomerMatchRowsDto })
  @ApiProblemResponse(400, 'Invalid query (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(404, NOT_FOUND)
  async rows(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ): Promise<shared.CustomerMatchRows> {
    res.setHeader('Cache-Control', NO_STORE);
    return guarded(this.imports.rows(actorOf(req), importIdParam(id), query));
  }

  @Post(':id/rows/:row/decision')
  @HttpCode(200)
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'decideCustomerMatchRow',
    description:
      'Settles a needs_review or name_mismatch row of a list uploaded into a segment: merge it into one of its candidates, or create a customer. A name_mismatch row with a phone is looked up on Zalo (lookup) instead of created. Only empty fields are filled.',
  })
  @ApiParam({ name: 'row', schema: { type: 'integer', minimum: 2 } })
  @ApiBody({ type: MatchRowDecisionDto })
  @ApiOkResponse({ type: CustomerMatchImportDto })
  @ApiProblemResponse(400, 'Invalid body (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, 'IMPORT_ROW_CHANGED: already decided; IMPORT_EXPIRED: file deleted.')
  async decideRow(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('row') row: string,
  ): Promise<shared.CustomerMatchImport> {
    if (!/^[1-9]\d{0,6}$/u.test(row)) throw new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
    return guarded(
      this.imports.decideRow(
        actorOf(req),
        importIdParam(id),
        Number(row),
        req.body as unknown,
        auditContextOf(req),
      ),
    );
  }

  @Get(':id/rows/download')
  @RequirePermission('customer.import')
  @ApiOperation({
    operationId: 'downloadCustomerMatchRows',
    description:
      'The whole matched or unmatched list as .xlsx (text cells, audited). Matched phones are masked without customer.phone.full; the unmatched list keeps the uploaded columns plus a reason and can be corrected and uploaded again.',
  })
  @ApiQuery({ name: 'outcome', enum: [...shared.CUSTOMER_MATCH_OUTCOMES] })
  @ApiProduces(XLSX_MEDIA_TYPE)
  @ApiOkResponse({ schema: { type: 'string', format: 'binary' } })
  @ApiProblemResponse(400, 'Invalid query (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_IMPORT)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, 'IMPORT_EXPIRED: the uploaded file is already deleted.')
  async download(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Query('outcome') outcome: unknown,
  ): Promise<StreamableFile> {
    const file = await guarded(
      this.imports.download(actorOf(req), importIdParam(id), outcome, auditContextOf(req)),
    );
    return xlsxFile(res, FILE_NAMES[file.outcome], file.bytes);
  }
}
