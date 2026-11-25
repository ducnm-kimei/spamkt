// S3-07c; US-INB-12; permissions.md §7.1 item 2g, §8; erd.md decision 24; CLAUDE.md invariants 1,
// 2, 7. One withTenant per call; permissions are read in the same transaction as the rows. Only the
// caller's rows; the conversation of each is re-scoped NOW in SQL (no chat.view nor chat.queue: 200
// with every conversation null, never 403). Names are masked unless customer.phone.full covers the
// customer. Marking read rings the caller's own bell (outbox notifications.changed, same
// transaction) only when a row changed. Nothing here is logged or audited (ids only, own rows).
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type MarkNotificationsReadResult,
  markNotificationsReadBodySchema,
  markNotificationsReadResultSchema,
  maskPhonesInText,
  type NotificationList,
  notificationListQuerySchema,
  notificationListSchema,
  scopeOf,
} from '@spamkt/shared';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { campaignViewWhere } from '../../campaign/campaign-scope.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { verifiedScope } from '../../rbac/scope-sql.js';
import { NOTIFICATIONS_CHANGED_EVENT, writeChatEvent } from '../chat-events.js';
import { type ConversationAccess, conversationAccessOf } from '../conversation-scope.js';
import { decodeInboxCursor } from '../inbox-cursor.js';
import type { InboxActor } from '../inbox.service.js';
import {
  countUnread,
  listNotifications,
  markNotificationsRead,
  type NotificationRow,
} from './notifications.repository.js';

const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const itemOf = (row: NotificationRow) => ({
  id: row.id,
  kind: row.kind,
  createdAt: row.createdAt,
  readAt: row.readAt,
  conversation:
    row.conversationId === null
      ? null
      : {
          id: row.conversationId,
          name: row.name === null || row.phoneFull ? row.name : maskPhonesInText(row.name),
        },
  noteId: row.noteId,
  campaign: row.campaignId === null ? null : { id: row.campaignId },
});

@Injectable()
export class NotificationsService {
  async list(actor: InboxActor, rawQuery: unknown): Promise<NotificationList> {
    const parsed = notificationListQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) throw badRequest();
    const { cursor, limit } = parsed.data;
    const after = cursor === undefined ? undefined : decodeInboxCursor(cursor);
    if (cursor !== undefined && after === undefined) throw badRequest();
    const found = await withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      let access: ConversationAccess | undefined;
      try {
        access = conversationAccessOf(loaded.effective, actor.userId);
      } catch (error) {
        if (!(error instanceof AppException && error.getStatus() === 403)) throw error;
        access = undefined; // no chat access: the rows stay listed, their conversations hidden
      }
      const full = scopeOf(loaded.effective, 'customer.phone.full');
      const phone = full === undefined ? undefined : verifiedScope(full);
      const page = await listNotifications(
        tx,
        actor.userId,
        access,
        phone,
        campaignViewWhere(loaded.effective, actor.userId),
        { after, limit },
      );
      return { ...page, unreadCount: await countUnread(tx, actor.userId) };
    });
    return notificationListSchema.parse({
      items: found.rows.map(itemOf),
      nextCursor: found.nextCursor,
      unreadCount: found.unreadCount,
    });
  }

  async markRead(actor: InboxActor, rawBody: unknown): Promise<MarkNotificationsReadResult> {
    const parsed = markNotificationsReadBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const ids = 'ids' in parsed.data ? parsed.data.ids : 'all';
    const unreadCount = await withTenant(actor.tenantId, async (tx) => {
      const changed = await markNotificationsRead(tx, actor.userId, ids);
      if (changed > 0) {
        await writeChatEvent(tx, NOTIFICATIONS_CHANGED_EVENT, { userIds: [actor.userId] });
      }
      return countUnread(tx, actor.userId);
    });
    return markNotificationsReadResultSchema.parse({ unreadCount });
  }
}
