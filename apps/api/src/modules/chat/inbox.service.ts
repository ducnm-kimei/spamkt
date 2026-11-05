// S2-13; US-INB-04/05; permissions.md §5, §7.1, §8; invariants 2, 7, 8. One withTenant per call:
// permissions (chat.view ∪ chat.queue, customer.phone.full) are read in the same transaction as
// the rows, never from the cache. Names are masked unless phoneFull; a full phone is audited in
// the same transaction. Media URLs are signed after the transaction. Nothing here is logged.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type ConversationCounts,
  type ConversationDetail,
  type ConversationDoneResult,
  type ConversationList,
  type ConversationListItem,
  conversationCountsSchema,
  conversationDetailSchema,
  conversationDoneBodySchema,
  conversationDoneResultSchema,
  conversationListQuerySchema,
  conversationListSchema,
  type MarkReadResult,
  markReadBodySchema,
  markReadResultSchema,
  maskPhone,
  maskPhonesInText,
  type MessagePage,
  messagePageQuerySchema,
  messagePageSchema,
  type Scope,
  scopeOf,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { MediaStorage } from '../../platform/storage/media-storage.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { type ScopeAccess, verifiedScope } from '../rbac/scope-sql.js';
import { type ConversationAccess, conversationAccessOf } from './conversation-scope.js';
import { decodeInboxCursor, type InboxCursor } from './inbox-cursor.js';
import {
  type ConversationRow,
  countUnassigned,
  findConversationDetail,
  listConversations,
} from './inbox.repository.js';
import { attachmentView } from './media/attachment-view.js';
import {
  type AttachmentRow,
  listAttachments,
  listMessages,
  markDone,
  markRead,
} from './message-page.repository.js';

export interface InboxActor {
  tenantId: string;
  userId: string;
}

const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const nameOf = (name: string | null, phoneFull: boolean) =>
  name === null || phoneFull ? name : maskPhonesInText(name);
// A mask can be longer than the digits it hides: cut back to the 20000 code points of the schema.
const textOf = (text: string | null, phoneFull: boolean) => {
  const shown = nameOf(text, phoneFull);
  return shown === null || shown === text ? shown : [...shown].slice(0, 20000).join('');
};

function cursorOf(cursor: string | undefined): InboxCursor | undefined {
  if (cursor === undefined) return undefined;
  const after = decodeInboxCursor(cursor);
  if (after === undefined) throw badRequest();
  return after;
}
// No storage configured: the same view without links (no key given, so it is never called).
const NO_STORAGE = { createReadUrl: () => Promise.reject(new Error('NO_MEDIA_STORAGE')) };

function itemOf(row: ConversationRow): ConversationListItem {
  const { phoneFull, ...item } = row;
  return {
    ...item,
    name: nameOf(row.name, phoneFull),
    lastMessagePreview: nameOf(row.lastMessagePreview, phoneFull),
  };
}

@Injectable()
export class InboxService {
  constructor(
    private readonly audit: AuditWriter,
    private readonly storage: Pick<MediaStorage, 'createReadUrl'> | null,
  ) {}

  private inTenant<T>(
    actor: InboxActor,
    branchFilter: readonly string[] | undefined,
    fn: (tx: Tx, access: ConversationAccess, phone: Scope | undefined) => Promise<T>,
  ): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      const access = conversationAccessOf(loaded.effective, actor.userId, branchFilter);
      const phone = scopeOf(loaded.effective, 'customer.phone.full');
      return fn(tx, access, phone === undefined ? undefined : verifiedScope(phone));
    });
  }

  async list(
    actor: InboxActor,
    branchFilter: readonly string[] | undefined,
    rawQuery: unknown,
  ): Promise<ConversationList> {
    const parsed = conversationListQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw badRequest();
    const { cursor, limit, channelAccountId, status, queue } = parsed.data;
    const after = cursorOf(cursor);
    const filters = {
      ...(channelAccountId === undefined ? {} : { channelAccountId }),
      ...(status === undefined ? {} : { status }),
      ...(queue === undefined ? {} : { queue }),
    };
    const page = await this.inTenant(actor, branchFilter, (tx, access, phone) =>
      listConversations(tx, access, phone, {
        filters,
        ...(after === undefined ? {} : { after }),
        limit,
      }),
    );
    return conversationListSchema.parse({
      items: page.rows.map(itemOf),
      nextCursor: page.nextCursor,
    });
  }

  async counts(
    actor: InboxActor,
    branchFilter: readonly string[] | undefined,
  ): Promise<ConversationCounts> {
    const unassigned = await this.inTenant(actor, branchFilter, (tx, access) =>
      countUnassigned(tx, access),
    );
    return conversationCountsSchema.parse({ unassigned });
  }

  async detail(actor: InboxActor, id: string, context?: AuditContext): Promise<ConversationDetail> {
    return this.inTenant(actor, undefined, async (tx, access, phoneScope) => {
      const row = await findConversationDetail(tx, access, phoneScope, id);
      const {
        statusAt,
        phone: rawPhone,
        channelAccountDisplayName,
        customerPrimaryBranchId,
        customerPrimaryBranchName,
        ...listRow
      } = row;
      let customer: ConversationDetail['customer'] = null;
      if (row.customerId !== null && row.threadType === 'user') {
        let phone: string | null = null;
        if (rawPhone !== null && row.phoneFull) {
          phone = rawPhone;
          await this.audit.record(tx, {
            action: 'customer.phone_viewed',
            actor: { kind: 'user', id: actor.userId },
            objectId: row.customerId,
            ...(context === undefined ? {} : { context }),
          });
        } else if (rawPhone !== null) {
          phone = maskPhone(rawPhone);
        }
        customer = {
          id: row.customerId,
          displayName: nameOf(row.name, row.phoneFull),
          primaryBranchId: customerPrimaryBranchId!,
          primaryBranchName: customerPrimaryBranchName!,
          phone,
        };
      }
      return conversationDetailSchema.parse({
        ...itemOf(listRow),
        statusAt,
        channelAccount: { id: row.channelAccountId, displayName: channelAccountDisplayName },
        customer,
      });
    });
  }

  async messages(actor: InboxActor, id: string, rawQuery: unknown): Promise<MessagePage> {
    const parsed = messagePageQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw badRequest();
    const after = cursorOf(parsed.data.cursor);
    const options = { ...(after === undefined ? {} : { after }), limit: parsed.data.limit };
    const page = await this.inTenant(actor, undefined, async (tx, access, phone) => {
      const { rows, nextCursor, phoneFull } = await listMessages(tx, access, id, options, phone);
      const shown = rows.filter((row) => !row.recalled).map((row) => row.id);
      return { rows, nextCursor, attachments: await listAttachments(tx, shown), phoneFull };
    });
    // Signed after the transaction (local computation, still never inside withTenant).
    const unsigned = { storageKey: null, thumbnailKey: null };
    const sign = async (row: AttachmentRow) => ({
      ...(this.storage === null
        ? await attachmentView(NO_STORAGE, actor.tenantId, { ...row, ...unsigned })
        : await attachmentView(this.storage, actor.tenantId, row)),
      fileName: row.fileName,
    });
    const views = await Promise.all(
      page.attachments.map(async (row) => ({ messageId: row.messageId, view: await sign(row) })),
    );
    // The list/detail phoneFull of this conversation: phones in text and sender names are masked
    // unless it is true (a recalled message has no text).
    const { phoneFull } = page;
    return messagePageSchema.parse({
      items: page.rows.map((row) => ({
        id: row.id,
        sentAt: row.sentAt.toISOString(),
        direction: row.direction,
        origin: row.origin,
        contentKind: row.contentKind,
        text: textOf(row.text, phoneFull),
        recalled: row.recalled,
        sendStatus: row.sendStatus,
        sendError: row.sendError,
        externalMessageId: row.externalMessageId,
        // Staff names are not masked; a name means the join found the sending user.
        sentBy: row.sentByName === null ? null : { id: row.sentByUserId!, name: row.sentByName },
        senderName: nameOf(row.senderName, phoneFull),
        attachments: row.recalled
          ? []
          : views.filter((v) => v.messageId === row.id).map((v) => v.view),
      })),
      nextCursor: page.nextCursor,
    });
  }

  async read(actor: InboxActor, id: string, rawBody: unknown): Promise<MarkReadResult> {
    const parsed = markReadBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const result = await this.inTenant(actor, undefined, (tx, access) =>
      markRead(tx, access, id, actor.userId, parsed.data.messageId),
    );
    return markReadResultSchema.parse(result);
  }

  async done(
    actor: InboxActor,
    sendAccess: ScopeAccess,
    id: string,
    rawBody: unknown,
  ): Promise<ConversationDoneResult> {
    if (sendAccess.userId !== actor.userId) throw new TypeError('done access is for the caller');
    if (!conversationDoneBodySchema.safeParse(rawBody ?? {}).success) throw badRequest();
    const result = await withTenant(actor.tenantId, (tx) => markDone(tx, sendAccess, id));
    return conversationDoneResultSchema.parse(result);
  }
}
