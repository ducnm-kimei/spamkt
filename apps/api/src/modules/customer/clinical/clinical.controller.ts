// S3-12d (Q-28 (1a)+(3a); brainstorm §3.1-3.4; US-CUS-08/09/10): the skin/health (clinical) routes
// of a customer, kept apart from customer.controller.ts. The guard gates the route permission; the
// service reloads permissions and scopes in its transaction. Every route is no-store.
// S3-12e: the audited clinical reads (profile, notes, photo metadata), one audit row per answer.
// S3-12f: the clinical writes (profile edit, note), answered without clinical text.
// S13-03b: session metrics and per-item customer visibility (PUT, no clinical text answered).
// S3-12h: before/after photos; no answer but the upload slot and the signed URL names an object.
import {
  applyDecorators,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiNoContentResponse,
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
import { ClinicalPhotosService } from './clinical-photos.service.js';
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
const VISIBILITY = {
  enum: [...shared.CLINICAL_VISIBILITIES],
  description: 'Shown to the customer in the app, or internal (no stored row = internal).',
} as const;
const PIGMENT = { enum: [...shared.PIGMENT_LEVELS] } as const;
const SCORE = { type: 'integer', minimum: 0, maximum: 100 } as const;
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
  @ApiProperty({
    ...UUID,
    type: String,
    nullable: true,
    description: 'The session it belongs to.',
  })
  appointmentId!: string | null;
  @ApiProperty(VISIBILITY) visibility!: shared.ClinicalNote['visibility'];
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
  @ApiProperty({
    ...UUID,
    type: String,
    nullable: true,
    description: 'The session it belongs to.',
  })
  appointmentId!: string | null;
  @ApiProperty(VISIBILITY) visibility!: shared.ClinicalPhotoMeta['visibility'];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
class ClinicalMetricsDto implements shared.ClinicalMetrics {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ ...UUID, description: 'The customer it was recorded for.' }) customerId!: string;
  @ApiProperty(UUID) appointmentId!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty({ ...SCORE, description: 'Decrypted.' }) skinScore!: number;
  @ApiProperty(PIGMENT) pigmentLevel!: shared.ClinicalMetrics['pigmentLevel'];
  @ApiProperty({ type: ConsentRecorderDto }) updatedBy!: ConsentRecorderDto;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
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
  @ApiProperty({ type: [ClinicalMetricsDto], maxItems: shared.CLINICAL_METRICS_MAX })
  metrics!: ClinicalMetricsDto[];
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
export class ClinicalMetricsPutDto implements shared.ClinicalMetricsPut {
  @ApiProperty({ type: 'integer', minimum: 0, description: 'The version read; 0: first save.' })
  version!: number;
  @ApiProperty(SCORE) skinScore!: number;
  @ApiProperty(PIGMENT) pigmentLevel!: shared.ClinicalMetricsPut['pigmentLevel'];
}
export class ClinicalMetricsWriteDto implements shared.ClinicalMetricsWrite {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class ClinicalVisibilityPutDto implements shared.ClinicalVisibilityPut {
  @ApiProperty({ enum: [...shared.CLINICAL_ITEM_KINDS] })
  itemKind!: shared.ClinicalVisibilityPut['itemKind'];
  @ApiProperty(UUID) itemId!: string;
  @ApiProperty(VISIBILITY) visibility!: shared.ClinicalVisibilityPut['visibility'];
}
export class ClinicalVisibilityWriteDto
  extends ClinicalVisibilityPutDto
  implements shared.ClinicalVisibilityWrite
{
  @ApiProperty({ description: 'false: the item already had that value; nothing was written.' })
  changed!: boolean;
}
const DATE = { type: String, format: 'date', nullable: true } as const;
export class ClinicalPhotoUploadRequestDto implements shared.ClinicalPhotoUploadRequest {
  @ApiProperty({ enum: [...shared.CLINICAL_PHOTO_TYPES], description: 'Declared only.' })
  contentType!: shared.ClinicalPhotoUploadRequest['contentType'];
}
export class ClinicalPhotoUploadDto implements shared.ClinicalPhotoUpload {
  @ApiProperty({ ...UUID, description: 'Send it to POST …/clinical/photos after the upload.' })
  uploadId!: string;
  @ApiProperty({ description: 'POST target (browser-reachable).' }) url!: string;
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Form fields to send unchanged, before the `file` field (which comes last).',
  })
  fields!: Record<string, string>;
  @ApiProperty({ format: 'date-time', description: 'The slot expires after 5 minutes.' })
  expiresAt!: string;
}
export class ClinicalPhotoCreateDto implements shared.ClinicalPhotoCreate {
  @ApiProperty(UUID) uploadId!: string;
  @ApiProperty({ enum: [...shared.CLINICAL_PHOTO_KINDS] })
  kind!: shared.ClinicalPhotoCreate['kind'];
  @ApiProperty({ ...DATE, required: false, description: 'Not after today (Asia/Ho_Chi_Minh).' })
  takenOn?: string | null;
  @ApiProperty({
    ...UUID,
    type: String,
    nullable: true,
    required: false,
    description: 'The session (an appointment checked in or later) the photo belongs to.',
  })
  appointmentId?: string | null;
}
export class ClinicalPhotoUrlDto implements shared.ClinicalPhotoUrl {
  @ApiProperty(UUID) photoId!: string;
  @ApiProperty({ description: 'Signed inline GET URL, valid for at most 5 minutes.' }) url!: string;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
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
  ClinicalPhotoUploadRequestDto, // S3-12h
  ClinicalPhotoUploadDto,
  ClinicalPhotoCreateDto,
  ClinicalPhotoUrlDto,
  ClinicalMetricsDto, // S13-03b
  ClinicalMetricsPutDto,
  ClinicalMetricsWriteDto,
  ClinicalVisibilityPutDto,
  ClinicalVisibilityWriteDto,
};

const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const NOT_FOUND = `Another tenant's, merged, out of scope, or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const C = shared.CLINICAL_ERROR_CODES;
const VIEW_DENIED = 'Missing customer.clinical.view or customer.view (PERMISSION_DENIED).';
const CONSENT_REQUIRED = `${C.CONSENT_REQUIRED}: no granted clinical_data consent in force (none, or withdrawn).`;
const NOTE_DENIED = 'Missing customer.clinical.note or customer.view (PERMISSION_DENIED).';
const PHOTO_PARAM = { name: 'photoId', schema: { type: 'string', format: 'uuid' } } as const;
const PHOTO_NOT_FOUND = `${NOT_FOUND} Also a photo outside the customer's merge lineage.`;
const STORAGE = 'Object storage not configured or unreachable (STORAGE_UNAVAILABLE).';
const LIMIT = `${C.PHOTO_LIMIT_REACHED}: ${shared.CLINICAL_PHOTO_MAX} photos on the merge lineage.`;
const NOT_UPLOADED = `${C.PHOTO_NOT_UPLOADED}: nothing uploaded under that id for this customer.`;
const BAD_BODY = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
/** S3-12h: what every photo route documents alike. */
const PhotoRoute = (operationId: string, description: string, denied: string) =>
  applyDecorators(
    ApiOperation({ operationId, description }),
    ApiParam(ID_PARAM),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(403, denied),
  );

@ApiTags('customers')
@Controller('customers')
export class ClinicalController {
  constructor(
    @Inject(ConsentsService) private readonly consents: ConsentsService,
    @Inject(ClinicalService) private readonly clinical: ClinicalService,
    @Inject(ClinicalPhotosService) private readonly photos: ClinicalPhotosService,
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

  @Put(':id/clinical/sessions/:appointmentId/metrics')
  @HttpCode(200)
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'saveCustomerClinicalSessionMetrics',
    description:
      'Creates (version 0) or edits (the version read) the skin score and pigment level of one session of the kept customer’s merge lineage (an appointment checked in or later). Values are encrypted; needs a granted clinical_data consent; one metrics audit row (ids only). The answer carries no values.',
  })
  @ApiParam(ID_PARAM)
  @ApiParam({ name: 'appointmentId', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ type: ClinicalMetricsPutDto })
  @ApiOkResponse({ type: ClinicalMetricsWriteDto })
  @ApiProblemResponse(400, BAD_BODY)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NOTE_DENIED)
  @ApiProblemResponse(
    404,
    `${NOT_FOUND} Also an appointment outside the customer's merge lineage or malformed.`,
  )
  @ApiProblemResponse(
    409,
    `${CONSENT_REQUIRED} ${C.SESSION_NOT_STARTED}: the appointment is not checked in. ${C.VERSION_CONFLICT}: the metrics changed since they were read.`,
  )
  async putMetrics(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('appointmentId') appointmentId: string,
  ): Promise<shared.ClinicalMetricsWrite> {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(
      this.clinical.putMetrics(
        actorOf(req),
        id,
        appointmentId,
        req.body as unknown,
        auditContextOf(req),
      ),
    );
  }

  @Put(':id/clinical/visibility')
  @HttpCode(200)
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'setCustomerClinicalVisibility',
    description:
      'Shows a note or photo of the kept customer’s merge lineage to the customer in the app, or keeps it internal. Needs a granted clinical_data consent; a change writes one visibility audit row, the same value again writes nothing (changed: false).',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: ClinicalVisibilityPutDto })
  @ApiOkResponse({ type: ClinicalVisibilityWriteDto })
  @ApiProblemResponse(400, BAD_BODY)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NOTE_DENIED)
  @ApiProblemResponse(404, `${NOT_FOUND} Also an item outside the customer's merge lineage.`)
  @ApiProblemResponse(409, CONSENT_REQUIRED)
  async setVisibility(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.ClinicalVisibilityWrite> {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(
      this.clinical.setVisibility(actorOf(req), id, req.body as unknown, auditContextOf(req)),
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

  @Post(':id/clinical/photos/uploads')
  @HttpCode(201)
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @PhotoRoute(
    'createCustomerClinicalPhotoUpload',
    'A 5-minute presigned POST for one before/after photo of the kept customer (jpeg/png/heic declared, up to 15 MiB). Needs a granted clinical_data consent and room under the photo cap; nothing is stored until the confirm.',
    NOTE_DENIED,
  )
  @ApiBody({ type: ClinicalPhotoUploadRequestDto })
  @ApiCreatedResponse({ type: ClinicalPhotoUploadDto })
  @ApiProblemResponse(400, BAD_BODY)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, `${CONSENT_REQUIRED} ${LIMIT}`)
  @ApiProblemResponse(503, STORAGE)
  async photoUpload(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(this.photos.slot(actorOf(req), id, req.body as unknown));
  }

  @Post(':id/clinical/photos')
  @HttpCode(201)
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @PhotoRoute(
    'addCustomerClinicalPhoto',
    'Confirms an upload: the type is read from the bytes, metadata (EXIF, location, XMP) is removed and the photo stored for the kept customer; the upload itself is always deleted. Needs a granted clinical_data consent; one clinical change audit row. The answer is metadata only.',
    NOTE_DENIED,
  )
  @ApiBody({ type: ClinicalPhotoCreateDto })
  @ApiCreatedResponse({ type: ClinicalPhotoMetaDto })
  @ApiProblemResponse(400, BAD_BODY)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, `${CONSENT_REQUIRED} ${LIMIT} ${NOT_UPLOADED}`)
  @ApiProblemResponse(415, `${C.PHOTO_INVALID}: not a readable jpeg/png/heic image, or too large.`)
  @ApiProblemResponse(503, STORAGE)
  async addPhoto(@Req() req: Request, @Param('id') id: string) {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(this.photos.create(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/clinical/photos/:photoId/url')
  @HttpCode(200)
  @RequirePermission('customer.clinical.view')
  @Header('Cache-Control', 'no-store')
  @PhotoRoute(
    'createCustomerClinicalPhotoUrl',
    'A signed inline URL (at most 5 minutes) of one photo of the kept customer’s merge lineage. Needs a granted clinical_data consent; every URL issued writes one clinical view audit row first.',
    VIEW_DENIED,
  )
  @ApiParam(PHOTO_PARAM)
  @ApiOkResponse({ type: ClinicalPhotoUrlDto })
  @ApiProblemResponse(404, PHOTO_NOT_FOUND)
  @ApiProblemResponse(409, CONSENT_REQUIRED)
  @ApiProblemResponse(503, STORAGE)
  async photoUrl(@Req() req: Request, @Param('id') id: string, @Param('photoId') photo: string) {
    scopeAccessOf(req, 'customer.clinical.view');
    return guarded(this.photos.url(actorOf(req), id, photo, auditContextOf(req)));
  }

  @Delete(':id/clinical/photos/:photoId')
  @HttpCode(204)
  @RequirePermission('customer.clinical.note')
  @Header('Cache-Control', 'no-store')
  @PhotoRoute(
    'deleteCustomerClinicalPhoto',
    'Deletes one photo of the kept customer’s merge lineage: the row and one clinical change audit row together, the object afterwards. Needs a granted clinical_data consent.',
    NOTE_DENIED,
  )
  @ApiParam(PHOTO_PARAM)
  @ApiNoContentResponse({ description: 'Deleted.' })
  @ApiProblemResponse(404, PHOTO_NOT_FOUND)
  @ApiProblemResponse(409, CONSENT_REQUIRED)
  async deletePhoto(@Req() req: Request, @Param('id') id: string, @Param('photoId') photo: string) {
    scopeAccessOf(req, 'customer.clinical.note');
    return guarded(this.photos.remove(actorOf(req), id, photo, auditContextOf(req)));
  }
}
