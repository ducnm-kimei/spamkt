// S3-12d (Q-28 (1a)+(3a); brainstorm §3.1-3.4; US-CUS-08/09/10): the skin/health (clinical) routes
// of a customer, kept apart from customer.controller.ts. The guard gates the route permission; the
// service reloads permissions and scopes in its transaction. Every route is no-store.
// S3-12e: the audited clinical reads (profile, notes, photo metadata), one audit row per answer.
// S3-12f: the clinical writes (profile edit, note), answered without clinical text.
import { Controller, Get, Header, HttpCode, Inject, Param, Patch, Post, Req } from '@nestjs/common';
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
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { ClinicalService } from './clinical.service.js';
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
const TEXT = { type: String, nullable: true, minLength: 1, description: 'Decrypted.' } as const;
class ClinicalProfileDto implements shared.ClinicalProfile {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ ...UUID, description: 'The customer it was written for.' }) customerId!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty(TEXT) skinCondition!: string | null;
  @ApiProperty(TEXT) allergies!: string | null;
  @ApiProperty(TEXT) contraindications!: string | null;
  @ApiProperty({ type: ConsentRecorderDto }) updatedBy!: ConsentRecorderDto;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
class ClinicalNoteDto implements shared.ClinicalNote {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ ...UUID, description: 'The customer it was written for.' }) customerId!: string;
  @ApiProperty({ enum: [...shared.CLINICAL_NOTE_KINDS] }) kind!: shared.ClinicalNote['kind'];
  @ApiProperty({ minLength: 1, description: TEXT.description }) body!: string;
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty({ type: ConsentRecorderDto }) author!: ConsentRecorderDto;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
class ClinicalPhotoMetaDto implements shared.ClinicalPhotoMeta {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) customerId!: string;
  @ApiProperty({ enum: [...shared.CLINICAL_PHOTO_KINDS] }) kind!: shared.ClinicalPhotoMeta['kind'];
  @ApiProperty() mimeType!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) sizeBytes!: number;
  @ApiProperty({ type: String, format: 'date', nullable: true }) takenOn!: string | null;
  @ApiProperty({ type: ConsentRecorderDto }) uploadedBy!: ConsentRecorderDto;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class CustomerClinicalDto implements shared.CustomerClinical {
  @ApiProperty({ ...UUID, description: 'The kept customer.' }) customerId!: string;
  @ApiProperty({ type: ConsentEntryDto, description: 'The consent in force (granted).' })
  consent!: ConsentEntryDto;
  @ApiProperty({ type: ClinicalProfileDto, nullable: true, description: 'The kept customer’s.' })
  profile!: ClinicalProfileDto | null;
  @ApiProperty({ type: [ClinicalProfileDto], description: 'Merged customers’, read-only.' })
  mergedProfiles!: ClinicalProfileDto[];
  @ApiProperty({ type: [ClinicalNoteDto], maxItems: shared.CLINICAL_NOTES_PAGE })
  notes!: ClinicalNoteDto[];
  @ApiProperty({ type: String, nullable: true, description: 'For GET …/clinical/notes.' })
  notesNextCursor!: string | null;
  @ApiProperty({ type: [ClinicalPhotoMetaDto], maxItems: shared.CLINICAL_PHOTOS_LIST_MAX })
  photos!: ClinicalPhotoMetaDto[];
}
export class ClinicalNotesPageDto implements shared.ClinicalNotesPage {
  @ApiProperty({ type: [ClinicalNoteDto], maxItems: shared.CLINICAL_NOTES_PAGE })
  items!: ClinicalNoteDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
const INPUT = {
  type: String,
  minLength: 1,
  maxLength: shared.CLINICAL_TEXT_MAX,
  description: `Trimmed; 1..${shared.CLINICAL_TEXT_MAX} code points, no NUL. Stored encrypted.`,
} as const;
const FIELD = {
  ...INPUT,
  nullable: true,
  required: false,
  description: 'null clears; absent keeps.',
};
export class ClinicalProfilePatchDto implements shared.ClinicalProfilePatch {
  @ApiProperty({ type: 'integer', minimum: 0, description: 'The version read; 0: no profile yet.' })
  version!: number;
  @ApiProperty(FIELD)
  skinCondition?: string | null;
  @ApiProperty(FIELD)
  allergies?: string | null;
  @ApiProperty(FIELD)
  contraindications?: string | null;
}
export class ClinicalNoteCreateDto implements shared.ClinicalNoteCreate {
  @ApiProperty({ enum: [...shared.CLINICAL_NOTE_KINDS] }) kind!: shared.ClinicalNoteCreate['kind'];
  @ApiProperty(INPUT) body!: string;
  @ApiProperty({ ...UUID, description: 'A branch the note scope covers.' }) branchId!: string;
}
export class ClinicalProfileWriteDto implements shared.ClinicalProfileWrite {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class ClinicalNoteWriteDto implements shared.ClinicalNoteWrite {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export const CLINICAL_MODELS = {
  ConsentRecorderDto,
  ConsentEntryDto,
  CustomerConsentsDto,
  ConsentRecordBodyDto,
  ClinicalProfileDto, // S3-12e
  ClinicalNoteDto,
  ClinicalPhotoMetaDto,
  CustomerClinicalDto,
  ClinicalNotesPageDto,
  ClinicalProfilePatchDto, // S3-12f
  ClinicalNoteCreateDto,
  ClinicalProfileWriteDto,
  ClinicalNoteWriteDto,
};

const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const NOT_FOUND = `Another tenant's, merged, out of scope, or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const C = shared.CLINICAL_ERROR_CODES;
const VIEW_DENIED = 'Missing customer.clinical.view or customer.view (PERMISSION_DENIED).';
const CONSENT_REQUIRED = `${C.CONSENT_REQUIRED}: no granted clinical_data consent in force (none, or withdrawn).`;
const NOTE_DENIED = 'Missing customer.clinical.note or customer.view (PERMISSION_DENIED).';

@ApiTags('customers')
@Controller('customers')
export class ClinicalController {
  constructor(
    @Inject(ConsentsService) private readonly consents: ConsentsService,
    @Inject(ClinicalService) private readonly clinical: ClinicalService,
  ) {}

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

  @Get(':id/clinical')
  @RequirePermission('customer.clinical.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCustomerClinical',
    description:
      'The skin/health record of a kept customer and its merge lineage: the kept profile, merged profiles (read-only), the newest notes and photo metadata. Needs a granted clinical_data consent; every answer writes one clinical view audit row (ids only) first.',
  })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: CustomerClinicalDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, VIEW_DENIED)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, CONSENT_REQUIRED)
  async view(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerClinical> {
    scopeAccessOf(req, 'customer.clinical.view');
    return guarded(this.clinical.view(actorOf(req), id, auditContextOf(req)));
  }

  @Get(':id/clinical/notes')
  @RequirePermission('customer.clinical.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCustomerClinicalNotes',
    description: `The clinical notes of a kept customer's merge lineage, newest first, ${shared.CLINICAL_NOTES_PAGE} per page. Needs a granted clinical_data consent; every page writes one clinical view audit row (ids only) first.`,
  })
  @ApiParam(ID_PARAM)
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: { type: 'string', minLength: 1, maxLength: 200 },
  })
  @ApiOkResponse({ type: ClinicalNotesPageDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, VIEW_DENIED)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, CONSENT_REQUIRED)
  async notes(@Req() req: Request, @Param('id') id: string): Promise<shared.ClinicalNotesPage> {
    scopeAccessOf(req, 'customer.clinical.view');
    return guarded(this.clinical.notes(actorOf(req), id, req.query, auditContextOf(req)));
  }
  @Patch(':id/clinical/profile')
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateCustomerClinicalProfile',
    description:
      'Creates (version 0) or edits (the version read) the kept customer’s skin/health profile: text fields are encrypted, null clears one, an absent one is kept. Needs a granted clinical_data consent; one clinical change audit row (field names only). The answer carries no clinical text.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: ClinicalProfilePatchDto })
  @ApiOkResponse({ type: ClinicalProfileWriteDto })
  @ApiProblemResponse(400, `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NOTE_DENIED)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    `${CONSENT_REQUIRED} ${C.VERSION_CONFLICT}: the profile changed since it was read.`,
  )
  async patchProfile(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.ClinicalProfileWrite> {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(
      this.clinical.patchProfile(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post(':id/clinical/notes')
  @HttpCode(201)
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'addCustomerClinicalNote',
    description:
      'Appends a doctor or session note (encrypted) to the kept customer, authored by the caller at a branch its customer.clinical.note scope covers. Needs a granted clinical_data consent; one clinical change audit row. The answer carries no clinical text.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: ClinicalNoteCreateDto })
  @ApiCreatedResponse({ type: ClinicalNoteWriteDto })
  @ApiProblemResponse(400, `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NOTE_DENIED)
  @ApiProblemResponse(
    404,
    `${NOT_FOUND} Also a branch the customer.clinical.note scope does not cover.`,
  )
  @ApiProblemResponse(409, CONSENT_REQUIRED)
  async addNote(@Req() req: Request, @Param('id') id: string): Promise<shared.ClinicalNoteWrite> {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(
      this.clinical.addNote(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }
}
