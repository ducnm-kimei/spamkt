// S2-13; US-INB-04/05; permissions.md §5, §7.1, §8; invariants 2, 7, 8. One withTenant per call:
// permissions (chat.view ∪ chat.queue, customer.phone.full; chat.send for "done" and the detail's
// display flag canSend) are read in the same transaction as the rows, never from the cache. Names,
// message text and attachment file names are masked unless phoneFull; a full phone is audited in
// the same transaction (detail: the customer's phone; message page: one row per page shown
// unmasked). Media URLs are signed after the transaction. Nothing here is logged.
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
  effectiveSlaMinutes,
  type MarkReadResult,
  markReadBodySchema,
  markReadResultSchema,
  maskPhone,
  type MessagePage,
  messagePageQuerySchema,
  messagePageSchema,
  type Scope,
  scopeOf,
} from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { tenants } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { MediaStorage } from '../../platform/storage/media-storage.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { verifiedScope } from '../rbac/scope-sql.js';
import {
  type ConversationAccess,
  conversationAccessOf,
  queueReachOf,
} from './conversation-scope.js';
import { decodeInboxCursor, type InboxCursor } from './inbox-cursor.js';
import {
  type ConversationRow,
  countUnassigned,
  findConversationDetail,
  listConversations,
} from './inbox.repository.js';
import { fileNameOf, linkOf, nameOf, textOf } from './content-mask.js';
import { signAvatars } from '../channel/avatar-view.js';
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

// S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2, 7: caller's transaction under RLS.
async function slaMinutesOf(tx: Tx, tenantId: string): Promise<number | null> {
  const [tenant] = await tx
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  return effectiveSlaMinutes(tenant?.settings);
}

const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);

function cursorOf(cursor: string | undefined): InboxCursor | undefined {
  if (cursor === undefined) return undefined;
  const after = decodeInboxCursor(cursor);
  if (after === undefined) throw badRequest();
  return after;
}
// No storage configured: the same view without links (no key given, so it is never called).
const NO_STORAGE = { createReadUrl: () => Promise.reject(new Error('NO_MEDIA_STORAGE')) };

// S26-02c: the stored key never leaves the service; only its signed URL (or null) does.
function itemOf(row: ConversationRow, avatarUrl: string | null): ConversationListItem {
  const { phoneFull, avatarKey, ...item } = row;
  void avatarKey;
  return {
    ...item,
    avatarUrl,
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
    fn: (
      tx: Tx,
      access: ConversationAccess,
      phone: Scope | undefined,
      send: Scope | undefined,
      queueReach: Scope | undefined,
      recalled: Scope | undefined,
      customerView: Scope | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      const access = conversationAccessOf(loaded.effective, actor.userId, branchFilter);
      const verified = (scope: Scope | undefined) =>
        scope === undefined ? undefined : verifiedScope(scope);
      const phone = verified(scopeOf(loaded.effective, 'customer.phone.full'));
      // chat.send and the queue reach (S3-06a): only the detail's display flag canSend (the send
      // routes read them again).
      const send = verified(scopeOf(loaded.effective, 'chat.send'));
      const recalled = verified(scopeOf(loaded.effective, 'chat.recalled.view'));
      // S3-17a; brainstorm §3.1: the list's tagId filter only (customer.view scope).
      const customerView = verified(scopeOf(loaded.effective, 'customer.view'));
      return fn(
        tx,
        { ...access, customerView },
        phone,
        send,
        queueReachOf(loaded.effective),
        recalled,
        customerView,
      );
    });
  }

  async list(
    actor: InboxActor,
    branchFilter: readonly string[] | undefined,
    rawQuery: unknown,
  ): Promise<ConversationList> {
    const parsed = conversationListQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw badRequest();
    const { cursor, limit, channelAccountId, status, queue, sla } = parsed.data;
    const { unread, assigneeUserId, tagId, q } = parsed.data;
    const after = cursorOf(cursor);
    const filters = {
      ...(channelAccountId === undefined ? {} : { channelAccountId }),
      ...(status === undefined ? {} : { status }),
      ...(queue === undefined ? {} : { queue }),
      ...(sla === undefined ? {} : { sla }),
      // S3-17a; US-INB-17; brainstorm §3.1; invariants 1, 2: inside the same scoped WHERE.
      ...(unread === undefined ? {} : { unread: true as const }),
      ...(assigneeUserId === undefined ? {} : { assigneeUserId }),
      ...(q === undefined ? {} : { q }),
    };
    const page = await this.inTenant(
      actor,
      branchFilter,
      async (tx, access, phone, _send, _queueReach, _recalled, customerView) => {
        // Tags are customer profile data: tagId needs customer.view (403 before any row is read)
        // and is narrowed to that scope.
        if (tagId !== undefined && customerView === undefined) {
          throw new AppException(403, PERMISSION_DENIED);
        }
        const tag =
          tagId === undefined || customerView === undefined
            ? {}
            : { tag: { id: tagId, customerScope: { userId: actor.userId, scope: customerView } } };
        return listConversations(tx, access, phone, {
          filters: { ...filters, ...tag },
          slaMinutes: await slaMinutesOf(tx, actor.tenantId),
          ...(after === undefined ? {} : { after }),
          limit,
        });
      },
    );
    // Signed after the transaction (no I/O inside withTenant); any failure yields null.
    const urls = await signAvatars(
      this.storage,
      actor.tenantId,
      page.rows.map((r) => r.avatarKey),
    );
    return conversationListSchema.parse({
      items: page.rows.map((r, i) => itemOf(r, urls[i] ?? null)),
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
    const parts = await this.inTenant(
      actor,
      undefined,
      async (tx, access, phoneScope, send, queueReach, recalled) => {
        const row = await findConversationDetail(
          tx,
          access,
          phoneScope,
          id,
          send,
          queueReach,
          recalled,
          await slaMinutesOf(tx, actor.tenantId),
        );
        const {
          statusAt,
          phone: rawPhone,
          canSend,
          canViewRecalled,
          channelAccountDisplayName,
          channelAccountRemoved,
          channelAccountNeedsReconnect,
          customerOptedOut,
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
            phone,
            optedOut: customerOptedOut,
          };
        }
        return {
          listRow,
          statusAt,
          canSend,
          canViewRecalled,
          channelAccount: {
            id: row.channelAccountId,
            displayName: channelAccountDisplayName,
            removed: channelAccountRemoved,
            needsReconnect: channelAccountNeedsReconnect,
          },
          customer,
        };
      },
    );
    const { listRow, ...rest } = parts;
    const [avatarUrl] = await signAvatars(this.storage, actor.tenantId, [listRow.avatarKey]);
    return conversationDetailSchema.parse({ ...itemOf(listRow, avatarUrl ?? null), ...rest });
  }

  async messages(
    actor: InboxActor,
    id: string,
    rawQuery: unknown,
    context?: AuditContext,
  ): Promise<MessagePage> {
    const parsed = messagePageQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw badRequest();
    const after = cursorOf(parsed.data.cursor);
    const options = { ...(after === undefined ? {} : { after }), limit: parsed.data.limit };
    const page = await this.inTenant(actor, undefined, async (tx, access, phone) => {
      const { rows, nextCursor, phoneFull } = await listMessages(tx, access, id, options, phone);
      const shown = rows.filter((row) => !row.recalled).map((row) => row.id);
      const attachments = await listAttachments(tx, shown);
      // Unmasked page: one row per request (the conversation and the viewer only, no content).
      if (phoneFull) {
        await this.audit.record(tx, {
          action: 'conversation.phone_viewed',
          actor: { kind: 'user', id: actor.userId },
          objectId: id,
          ...(context === undefined ? {} : { context }),
        });
      }
      return { rows, nextCursor, attachments, phoneFull };
    });
    // The list/detail phoneFull of this conversation: phones in text, sender names and attachment
    // file names are masked unless it is true (a recalled message has no text).
    const { phoneFull } = page;
    // Signed after the transaction (local computation, still never inside withTenant).
    const unsigned = { storageKey: null, thumbnailKey: null };
    const sign = async (row: AttachmentRow) => ({
      ...(this.storage === null
        ? await attachmentView(NO_STORAGE, actor.tenantId, { ...row, ...unsigned })
        : await attachmentView(this.storage, actor.tenantId, row)),
      fileName: fileNameOf(row.fileName, phoneFull),
    });
    const views = await Promise.all(
      page.attachments.map(async (row) => ({ messageId: row.messageId, view: await sign(row) })),
    );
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
        // A `queued` row's `unknown` is the processor's in-flight marker, not a result yet.
        sendError:
          row.sendStatus === 'queued' && row.sendError === 'unknown' ? null : row.sendError,
        externalMessageId: row.externalMessageId,
        // Staff names are not masked; a name means the join found the sending user.
        sentBy: row.sentByName === null ? null : { id: row.sentByUserId!, name: row.sentByName },
        senderName: nameOf(row.senderName, phoneFull),
        ...linkOf(row.linkUrl, phoneFull),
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

  /** Scoped by chat.send alone, read with the update (a grant revoked or narrowed after the
   * guard's check is honoured): none = 403, out of that scope = 404. */
  async done(actor: InboxActor, id: string, rawBody: unknown): Promise<ConversationDoneResult> {
    if (!conversationDoneBodySchema.safeParse(rawBody ?? {}).success) throw badRequest();
    const result = await withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      const send = scopeOf(loaded.effective, 'chat.send');
      if (send === undefined) throw new AppException(403, PERMISSION_DENIED);
      return markDone(tx, { userId: actor.userId, scope: verifiedScope(send) }, id);
    });
    return conversationDoneResultSchema.parse(result);
  }
}
