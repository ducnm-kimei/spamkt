// S3-07a; US-INB-11; permissions.md §5, §7.1 items 2d, 2g, §8; CLAUDE.md invariants 2, 6, 7, 8.
// One withTenant per call; permissions are read in the same transaction as the rows (the guard's
// check is not the scope). Create and delete need chat.send (none = 403) and the send scope
// (chat.send ∪ the queue reach, no assignment); the page has the message page's read scope. Bodies
// are masked unless customer.phone.full covers the conversation; an unmasked page showing a phone
// is audited once. Deletion is audited (ids only). The body never reaches a log, audit or outbox.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  createNoteBodySchema,
  type EffectivePermissions,
  INTERNAL_NOTE_BODY_MAX,
  type InternalNote,
  internalNoteSchema,
  maskPhonesInText,
  type NotePage,
  notePageQuerySchema,
  notePageSchema,
  scopeOf,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { verifiedScope } from '../../rbac/scope-sql.js';
import { NOTE_CREATED_EVENT, NOTE_DELETED_EVENT, writeChatEvent } from '../chat-events.js';
import { conversationAccessOf, queueReachOf, type SendAccess } from '../conversation-scope.js';
import { decodeInboxCursor } from '../inbox-cursor.js';
import type { InboxActor } from '../inbox.service.js';
import { findNoteTarget, insertNote, listNotes, softDeleteNote } from './notes.repository.js';

const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const userActor = (actor: InboxActor) => ({ kind: 'user' as const, id: actor.userId });
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });
const hasPhone = (body: string | null) => body !== null && maskPhonesInText(body) !== body;
/** A mask can be longer than the digits it hides: cut back to the schema's code points. */
const maskedOf = (note: InternalNote): InternalNote =>
  note.body === null
    ? note
    : { ...note, body: [...maskPhonesInText(note.body)].slice(0, INTERNAL_NOTE_BODY_MAX).join('') };

@Injectable()
export class NotesService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inTenant<T>(actor: InboxActor, fn: (tx: Tx, p: EffectivePermissions) => Promise<T>) {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      return fn(tx, loaded.effective);
    });
  }

  /** chat.send re-read in the transaction (none = 403), with the queue reach (S3-06a). */
  private sending<T>(actor: InboxActor, fn: (tx: Tx, access: SendAccess) => Promise<T>) {
    return this.inTenant(actor, (tx, effective) => {
      const send = scopeOf(effective, 'chat.send');
      if (send === undefined) throw new AppException(403, PERMISSION_DENIED);
      const queueReach = queueReachOf(effective);
      return fn(tx, { userId: actor.userId, send: verifiedScope(send), queueReach });
    });
  }

  /** The author sees the body as written (as a sent message): no mask, no audit. */
  async create(actor: InboxActor, conversationId: string, rawBody: unknown): Promise<InternalNote> {
    const parsed = createNoteBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const note = await this.sending(actor, async (tx, access) => {
      const { id, branchId } = await findNoteTarget(tx, access, conversationId);
      const authorUserId = actor.userId;
      const input = { conversationId: id, branchId, authorUserId, body: parsed.data.body };
      const created = await insertNote(tx, input);
      const event = { conversationId: id, noteId: created.id, authorUserId, mentionedUserIds: [] };
      await writeChatEvent(tx, NOTE_CREATED_EVENT, event);
      return created;
    });
    return internalNoteSchema.parse(note);
  }

  async list(actor: InboxActor, id: string, rawQuery: unknown, context?: AuditContext) {
    const parsed = notePageQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw badRequest();
    const { cursor, limit } = parsed.data;
    const after = cursor === undefined ? undefined : decodeInboxCursor(cursor);
    if (cursor !== undefined && after === undefined) throw badRequest();
    const page = await this.inTenant(actor, async (tx, effective) => {
      const access = conversationAccessOf(effective, actor.userId);
      const full = scopeOf(effective, 'customer.phone.full');
      const found = await listNotes(tx, access, id, { after, limit }, full && verifiedScope(full));
      if (found.phoneFull && found.notes.some((n) => hasPhone(n.body))) {
        const viewed = { actor: userActor(actor), objectId: id, ...withContext(context) };
        await this.audit.record(tx, { action: 'conversation.phone_viewed', ...viewed });
      }
      return found;
    });
    const items = page.phoneFull ? page.notes : page.notes.map(maskedOf);
    return notePageSchema.parse({ items, nextCursor: page.nextCursor }) satisfies NotePage;
  }

  /** Idempotent for the author: a repeat writes nothing (no event, no audit). */
  async remove(actor: InboxActor, id: string, noteId: string, context?: AuditContext) {
    await this.sending(actor, async (tx, access) => {
      if (!(await softDeleteNote(tx, access, id, noteId))) return;
      const ids = { conversationId: id.toLowerCase(), noteId: noteId.toLowerCase() };
      await writeChatEvent(tx, NOTE_DELETED_EVENT, ids);
      await this.audit.record(tx, {
        action: 'internal_note.deleted',
        actor: userActor(actor),
        objectId: ids.noteId,
        before: { conversationId: ids.conversationId },
        ...withContext(context),
      });
    });
  }
}
