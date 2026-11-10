// S3-09b (US-INB-16, Q-10; permissions.md §2, §5; CLAUDE.md invariants 2, 7, 8): the original
// content of one recalled message. One withTenant: chat.recalled.view (none: 403) and chat.view ∪
// queue are read in the transaction with the row, never from the cache; one message.recalled_viewed
// audit row (ids only) in the same transaction, so an audit failure returns nothing. Phones are
// masked as on the message page; a full phone shown is also a conversation.phone_viewed row. Media
// links are signed after the transaction. Nothing here is logged.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  maskPhonesInText,
  type RecalledContent,
  recalledContentBodySchema,
  recalledContentSchema,
  scopeOf,
} from '@spamkt/shared';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { MediaStorage } from '../../../platform/storage/media-storage.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { verifiedScope } from '../../rbac/scope-sql.js';
import { fileNameOf, linkOf, nameOf, textOf } from '../content-mask.js';
import { conversationAccessOf } from '../conversation-scope.js';
import type { InboxActor } from '../inbox.service.js';
import { findConversationPhoneFull } from '../inbox.repository.js';
import { attachmentView } from '../media/attachment-view.js';
import { type AttachmentRow, listAttachments } from '../message-page.repository.js';
import { findRecalledMessage } from './recalled.repository.js';

// No storage configured: the same view without links (no key given, so it is never called).
const NO_STORAGE = { createReadUrl: () => Promise.reject(new Error('NO_MEDIA_STORAGE')) };
const hasPhone = (value: string | null) => value !== null && maskPhonesInText(value) !== value;

@Injectable()
export class RecalledService {
  constructor(
    private readonly audit: AuditWriter,
    private readonly storage: Pick<MediaStorage, 'createReadUrl'> | null,
  ) {}

  async reveal(
    actor: InboxActor,
    conversationId: string,
    messageId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<RecalledContent> {
    if (!recalledContentBodySchema.safeParse(rawBody ?? {}).success) {
      throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    }
    const found = await withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      const recalled = scopeOf(loaded.effective, 'chat.recalled.view');
      if (recalled === undefined) throw new AppException(403, PERMISSION_DENIED);
      const access = conversationAccessOf(loaded.effective, actor.userId);
      const row = await findRecalledMessage(
        tx,
        access,
        verifiedScope(recalled),
        conversationId,
        messageId,
      );
      const phone = scopeOf(loaded.effective, 'customer.phone.full');
      const phoneScope = phone === undefined ? undefined : verifiedScope(phone);
      const phoneFull = await findConversationPhoneFull(tx, access, phoneScope, conversationId);
      const attachments = await listAttachments(tx, [row.id]);
      const by = { kind: 'user' as const, id: actor.userId };
      const ctx = context === undefined ? {} : { context };
      await this.audit.record(tx, {
        action: 'message.recalled_viewed',
        actor: by,
        objectId: row.id,
        after: { conversationId: row.conversationId },
        ...ctx,
      });
      const shown = [row.text, row.senderName, row.linkUrl, ...attachments.map((a) => a.fileName)];
      if (phoneFull && shown.some(hasPhone)) {
        await this.audit.record(tx, {
          action: 'conversation.phone_viewed',
          actor: by,
          objectId: row.conversationId,
          ...ctx,
        });
      }
      return { row, phoneFull, attachments };
    });
    const { row, phoneFull } = found;
    // Signed after the transaction (local computation, still never inside withTenant).
    const unsigned = { storageKey: null, thumbnailKey: null };
    const sign = async (a: AttachmentRow) => ({
      ...(this.storage === null
        ? await attachmentView(NO_STORAGE, actor.tenantId, { ...a, ...unsigned })
        : await attachmentView(this.storage, actor.tenantId, a)),
      fileName: fileNameOf(a.fileName, phoneFull),
    });
    return recalledContentSchema.parse({
      id: row.id,
      conversationId: row.conversationId,
      sentAt: row.sentAt.toISOString(),
      recalledAt: row.recalledAt.toISOString(),
      direction: row.direction,
      origin: row.origin,
      contentKind: row.contentKind,
      text: textOf(row.text, phoneFull),
      ...linkOf(row.linkUrl, phoneFull),
      senderName: nameOf(row.senderName, phoneFull),
      attachments: await Promise.all(found.attachments.map(sign)),
    });
  }
}
