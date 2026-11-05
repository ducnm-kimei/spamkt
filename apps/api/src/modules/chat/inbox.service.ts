// S2-13; US-INB-04/05; permissions.md §5, §7.1, §8; invariants 2, 7, 8. One withTenant per call:
// permissions (chat.view ∪ chat.queue, customer.phone.full) are read in the same transaction as
// the rows, never from the cache. Names are masked unless phoneFull; a full phone is audited in
// the same transaction. Nothing here is logged.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type ConversationCounts,
  type ConversationDetail,
  type ConversationList,
  type ConversationListItem,
  conversationCountsSchema,
  conversationDetailSchema,
  conversationListQuerySchema,
  conversationListSchema,
  maskPhone,
  maskPhonesInText,
  type Scope,
  scopeOf,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { verifiedScope } from '../rbac/scope-sql.js';
import { type ConversationAccess, conversationAccessOf } from './conversation-scope.js';
import { decodeInboxCursor, type InboxCursor } from './inbox-cursor.js';
import {
  type ConversationRow,
  countUnassigned,
  findConversationDetail,
  listConversations,
} from './inbox.repository.js';

export interface InboxActor {
  tenantId: string;
  userId: string;
}

const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const nameOf = (name: string | null, phoneFull: boolean) =>
  name === null || phoneFull ? name : maskPhonesInText(name);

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
  constructor(private readonly audit: AuditWriter) {}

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
    let after: InboxCursor | undefined;
    if (cursor !== undefined) {
      after = decodeInboxCursor(cursor);
      if (after === undefined) throw badRequest();
    }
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
}
