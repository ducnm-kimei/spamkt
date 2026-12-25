// segment-import-spec.md: confirms an uploaded customer list into a new segment. The route sits with
// the import it names: no other operation takes an import identifier (import-contract.test.ts).
import { Controller, Header, Inject, Param, Post, Req } from '@nestjs/common';
import { ApiBody, ApiCreatedResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import type * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { importIdParam } from '../customer/import/import.controller.js';
import { SegmentDto } from './segment.controller.js';
import { SegmentUploadService } from './segment-upload.service.js';

export class UploadSegmentBodyDto implements shared.SegmentUploadBody {
  @ApiProperty({ minLength: 1, maxLength: 120 }) name!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) branchId!: string | null;
  @ApiProperty({ format: 'uuid', description: 'The Zalo account that looks phones up.' })
  channelAccountId!: string;
}

@ApiTags('campaign')
@Controller('customers/match-imports')
export class SegmentUploadController {
  constructor(@Inject(SegmentUploadService) private readonly svc: SegmentUploadService) {}

  @Post(':id/segment')
  @RequirePermission('customer.import')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createSegmentFromMatchImport',
    description:
      'Confirms the creator’s previewed list into a new segment; also needs campaign.create. Matched customers join at once. Phones of unfound rows are looked up on the account, 25 an hour, and join an existing customer or become a new one.',
  })
  @ApiBody({ type: UploadSegmentBodyDto })
  @ApiCreatedResponse({ type: SegmentDto })
  @ApiProblemResponse(400, 'Invalid body (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(
    403,
    'Missing customer.import at all or campaign.create (PERMISSION_DENIED), or plan without campaign (CAMPAIGN_DISABLED).',
  )
  @ApiProblemResponse(404, 'List, branch or account absent or outside scope (NOT_FOUND).')
  @ApiProblemResponse(
    409,
    'SEGMENT_NAME_TAKEN, IMPORT_EXPIRED, IMPORT_LIMIT, or IMPORT_IN_PROGRESS (also when this list was already confirmed).',
  )
  async upload(@Req() req: Request, @Param('id') id: string): Promise<SegmentDto> {
    return guarded(
      this.svc.upload(actorOf(req), importIdParam(id), req.body as unknown, auditContextOf(req)),
    );
  }
}
