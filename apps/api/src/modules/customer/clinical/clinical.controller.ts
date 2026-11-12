// S3-12d (Q-28 (1a)+(3a); brainstorm §3.1-3.4; US-CUS-08/09/10): the skin/health (clinical) routes
// of a customer, kept apart from customer.controller.ts. The guard gates the route permission; the
// service reloads permissions and scopes in its transaction. Every route is no-store.
import { Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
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
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { ConsentsService } from './consents.service.js';

const UUID = { format: 'uuid' } as const;
const VERSION = { pattern: shared.CONSENT_TEXT_VERSION_PATTERN.source } as const;
type Entry = shared.ConsentEntry;

class ConsentRecorderDto {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Phones masked.' })
  name!: string | null;
}
export class ConsentEntryDto implements Entry {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ enum: [...shared.CONSENT_STATUSES] }) status!: Entry['status'];
  @ApiProperty({ ...VERSION, description: 'The consent text version it was given on.' })
  textVersion!: string;
  @ApiProperty({ enum: [...shared.CONSENT_METHODS] }) method!: Entry['method'];
  @ApiProperty({ ...UUID, description: 'The branch it was recorded at.' }) branchId!: string;
  @ApiProperty({ type: ConsentRecorderDto }) recordedBy!: ConsentRecorderDto;
  @ApiProperty({ format: 'date-time' }) recordedAt!: string;
}
export class CustomerConsentsDto implements shared.CustomerConsents {
  @ApiProperty({ ...UUID, description: 'The kept customer.' }) customerId!: string;
  @ApiProperty({
    type: ConsentEntryDto,
    nullable: true,
    description: 'The newest consent of the merge lineage; in force only when granted.',
  })
  effective!: ConsentEntryDto | null;
  @ApiProperty({
    ...VERSION,
    type: String,
    nullable: true,
    description: "The tenant's consent text version; null: not configured.",
  })
  currentTextVersion!: string | null;
  @ApiProperty({
    type: [ConsentEntryDto],
    maxItems: shared.CONSENT_HISTORY_MAX,
    description: 'Newest first, merged profiles included.',
  })
  history!: ConsentEntryDto[];
}
export class ConsentRecordBodyDto implements shared.ConsentRecordBody {
  @ApiProperty({ enum: [...shared.CONSENT_STATUSES] }) status!: shared.ConsentRecordBody['status'];
  @ApiProperty({
    ...UUID,
    description: 'An active branch the caller’s customer.clinical.note scope covers.',
  })
  branchId!: string;
}
export const CLINICAL_MODELS = {
  ConsentRecorderDto,
  ConsentEntryDto,
  CustomerConsentsDto,
  ConsentRecordBodyDto,
};

const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const NOT_FOUND = `Another tenant's, merged, out of scope, or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const C = shared.CLINICAL_ERROR_CODES;

@ApiTags('customers')
@Controller('customers')
export class ClinicalController {
  constructor(@Inject(ConsentsService) private readonly consents: ConsentsService) {}

  @Get(':id/consents')
  @RequirePermission('customer.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCustomerConsents',
    description:
      'The clinical_data consents of one customer (its merge lineage), newest first, within the customer.view scope.',
  })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: CustomerConsentsDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async list(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerConsents> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.consents.list(actorOf(req), id));
  }

  @Post(':id/consents')
  @HttpCode(201)
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'recordCustomerConsent',
    description:
      'Records that the customer granted or withdrew consent to skin/health data (staff_attested, append-only; one customer.consent_changed audit row). Granting stamps the tenant consent text version; withdrawing stamps the version of the consent in force.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: ConsentRecordBodyDto })
  @ApiCreatedResponse({ type: CustomerConsentsDto })
  @ApiProblemResponse(400, `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.clinical.note or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(
    404,
    `${NOT_FOUND} Also a branch the customer.clinical.note scope does not cover.`,
  )
  @ApiProblemResponse(
    409,
    `${C.CONSENT_TEXT_NOT_CONFIGURED}: granting before the tenant sets its consent text version. ${C.CONSENT_UNCHANGED}: already granted on the current version, or withdrawing a consent not in force.`,
  )
  async record(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerConsents> {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(
      this.consents.record(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }
}
