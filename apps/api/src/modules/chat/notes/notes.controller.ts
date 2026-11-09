// S3-07a; US-INB-11; permissions.md §7.1 item 2g, §8: internal notes of a conversation. Page with
// chat.view (the message page's scope); create and delete with chat.send (the send scope, queue
// included; no assignment). Any miss is the same 404; no-store.
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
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
import {
  API_ERROR_CODES,
  CHAT_NOTE_ERROR_CODES,
  type CreateNoteBody,
  INBOX_PAGE_DEFAULT_LIMIT as DEFAULT,
  INBOX_PAGE_MAX_LIMIT as MAX,
  INTERNAL_NOTE_BODY_MAX as BODY_MAX,
  type InternalNote,
  NOTE_DELETE_WINDOW_MINUTES as MINUTES,
  type NotePage,
} from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { RequirePermission } from '../../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../../rbac/permission.guard.js';
import { NotesService } from './notes.service.js';

const BODY = 'null once deleted. Phones masked without customer.phone.full.';
const STAFF = {
  id: { type: 'string', format: 'uuid' },
  name: { type: 'string', minLength: 1 },
} as const;
export class InternalNoteDto implements InternalNote {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) conversationId!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: 'object', properties: STAFF, required: ['id', 'name'] })
  author!: InternalNote['author'];
  @ApiProperty({ type: String, nullable: true, maxLength: BODY_MAX, description: BODY })
  body!: string | null;
  @ApiProperty() deleted!: boolean;
  @ApiProperty({ description: `Display only: own note, not deleted, under ${MINUTES} minutes.` })
  canDelete!: boolean;
  @ApiProperty({
    type: 'array',
    maxItems: 10,
    items: { type: 'object', properties: { userId: STAFF.id, name: STAFF.name } },
  })
  mentions!: InternalNote['mentions'];
}
export class NotePageDto implements NotePage {
  @ApiProperty({ type: [InternalNoteDto], maxItems: MAX }) items!: InternalNoteDto[];
  @ApiProperty({ type: String, nullable: true, description: 'Opaque cursor of older notes.' })
  nextCursor!: string | null;
}
export class CreateNoteBodyDto implements CreateNoteBody {
  @ApiProperty({ minLength: 1, maxLength: BODY_MAX, description: 'Not blank.' })
  body!: string;
}

export const NOTE_MODELS = { InternalNoteDto, NotePageDto, CreateNoteBodyDto };

const uuidParam = (name: string) => ({ name, schema: { type: 'string', format: 'uuid' } }) as const;
const LIMIT = { type: 'integer', minimum: 1, maximum: MAX, default: DEFAULT } as const;
const NOT_FOUND = `Missing, out of scope or another tenant's (${API_ERROR_CODES.NOT_FOUND}, same body).`;
const SEND_404 = `${NOT_FOUND} Scope: chat.send, or an unassigned 1-1 thread of the queue reach.`;
const NO_SEND = 'Missing chat.send (PERMISSION_DENIED).';
const OWN = `Soft delete one's own note within ${MINUTES} minutes; a repeat is 204.`;
const { NOTE_DELETE_EXPIRED } = CHAT_NOTE_ERROR_CODES;
const MERGE =
  'Newest first, keyset cursor as the message page. A separate stream: the client merges two descending streams; render only items newer than the oldest loaded item of any stream that still has a next page.';

@ApiTags('conversations')
@Controller('conversations/:id/notes')
export class NotesController {
  constructor(@Inject(NotesService) private readonly notes: NotesService) {}

  @Get()
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listConversationNotes',
    summary: 'Page notes.',
    description: MERGE,
  })
  @ApiParam(uuidParam('id'))
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string' } })
  @ApiQuery({ name: 'limit', required: false, schema: LIMIT })
  @ApiOkResponse({ type: NotePageDto })
  @ApiProblemResponse(400, `Invalid query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.view and chat.queue (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async list(@Req() req: Request, @Param('id') id: string): Promise<NotePage> {
    scopeAccessOf(req, 'chat.view');
    return guarded(this.notes.list(actorOf(req), id, req.query, auditContextOf(req)));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createConversationNote', summary: 'Never sent to the customer.' })
  @ApiParam(uuidParam('id'))
  @ApiBody({ type: CreateNoteBodyDto })
  @ApiCreatedResponse({ type: InternalNoteDto })
  @ApiProblemResponse(400, `Invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SEND)
  @ApiProblemResponse(404, SEND_404)
  async create(@Req() req: Request, @Param('id') id: string): Promise<InternalNote> {
    scopeAccessOf(req, 'chat.send');
    return guarded(this.notes.create(actorOf(req), id, req.body as unknown));
  }

  @Delete(':noteId')
  @HttpCode(204)
  @RequirePermission('chat.send')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'deleteConversationNote', summary: OWN })
  @ApiParam(uuidParam('id'))
  @ApiParam(uuidParam('noteId'))
  @ApiNoContentResponse({ description: 'Deleted, or already deleted by the caller.' })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_SEND)
  @ApiProblemResponse(404, `${SEND_404} Also another author's note.`)
  @ApiProblemResponse(409, `Older than ${MINUTES} minutes (${NOTE_DELETE_EXPIRED}).`)
  async remove(@Req() req: Request, @Param('id') id: string, @Param('noteId') note: string) {
    scopeAccessOf(req, 'chat.send');
    await guarded(this.notes.remove(actorOf(req), id, note, auditContextOf(req)));
  }
}
