// S3-10a: permissions and search index read in the same tenant transaction as the page.
// S3-10b: the profile (phones always masked) and the audited full phone reveal; nothing logged.
// S3-10d: detailIn/maskedDetail shared with the profile writes (customer-write.service.ts).
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { nameOf } from '../chat/content-mask.js';
import type { ConversationAccess } from '../chat/conversation-scope.js';
import { decodeInboxCursor, encodeInboxCursor } from '../chat/inbox-cursor.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { verifiedScope } from '../rbac/scope-sql.js';
import { customerAccessOf } from './customer-scope.js';
import {
  findCustomerDetail,
  findPhonesForReveal,
  listCustomers,
  type CustomerSearch,
} from './customer-read.repository.js';

type Actor = { tenantId: string; userId: string };
export const scopeIn = (effective: shared.EffectivePermissions, key: shared.Permission) => {
  const found = shared.scopeOf(effective, key);
  return found === undefined ? undefined : verifiedScope(found);
};
export async function permissionsOf(tx: Tx, userId: string) {
  const loaded = await loadEffectivePermissions(tx, userId);
  if (loaded === undefined)
    throw new AppException(401, shared.AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return loaded.effective;
}

/** The raw profile of `id` in the caller's transaction (S3-10d: also after a write). */
export function detailIn(
  tx: Tx,
  effective: shared.EffectivePermissions,
  userId: string,
  id: string,
) {
  const access = customerAccessOf(effective, userId);
  // Not conversationAccessOf: without chat permissions the profile still answers, with [].
  const [view, queue] = [scopeIn(effective, 'chat.view'), scopeIn(effective, 'chat.queue')];
  const chat: ConversationAccess | undefined = (view ?? queue) && { userId, view, queue };
  return findCustomerDetail(tx, access, id, scopeIn(effective, 'customer.edit'), chat);
}

/** The profile as answered: profile text is always masked, full numbers come only from the
 * audited reveal route. */
export function maskedDetail(
  row: Awaited<ReturnType<typeof findCustomerDetail>>,
): shared.CustomerDetail {
  const { phoneFull, phone, mergedFromId, customFields, ...rest } = row;
  void phoneFull; // consumed only by the reveal route
  const text = (value: string | null) => nameOf(value, false);
  const at = (value: string) => new Date(value).toISOString();
  return shared.customerDetailSchema.parse({
    ...rest,
    mergedFromId,
    fullName: text(row.fullName),
    displayName: text(row.displayName),
    phone: phone === null ? null : shared.maskPhone(phone),
    address: text(row.address),
    createdAt: at(row.createdAt),
    updatedAt: at(row.updatedAt),
    optedOutAt: row.optedOutAt === null ? null : at(row.optedOutAt),
    customFields: Object.fromEntries(
      Object.entries(customFields).map(([k, v]) => [k, typeof v === 'string' ? text(v) : v]),
    ),
    identities: row.identities.map(({ kind, id, value, ...zalo }) =>
      kind === 'phone'
        ? { kind, id, phone: shared.maskPhone(value ?? '') }
        : {
            kind,
            id,
            ...zalo,
            channelAccountName: text(zalo.channelAccountName),
            zaloName: text(zalo.zaloName),
          },
    ),
    conversations: row.conversations.map((c) => ({ ...c, lastMessageAt: at(c.lastMessageAt) })),
  });
}

@Injectable()
export class CustomerService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}
  async list(
    actor: Actor,
    branchFilter: readonly string[] | undefined,
    rawQuery: unknown,
  ): Promise<shared.CustomerList> {
    const parsed = shared.customerListQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { q, cursor, limit } = parsed.data;
    const after = cursor === undefined ? undefined : decodeInboxCursor(cursor);
    if (
      cursor !== undefined &&
      (after === undefined || encodeInboxCursor(after.at, after.id) !== cursor)
    )
      throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const page = await withTenant(actor.tenantId, async (tx) => {
      const access = customerAccessOf(
        await permissionsOf(tx, actor.userId),
        actor.userId,
        branchFilter,
      );
      let search: CustomerSearch = { kind: 'none' };
      if (q !== undefined) {
        if (/\p{Nd}/u.test(q)) {
          const e164 = shared.normalizePhone(q);
          const hex =
            e164 === undefined
              ? null
              : await this.crypto.blindIndex(tx, actor.tenantId, new Sensitive(e164), 'phone');
          search = { kind: 'phone', bidx: hex === null ? null : Buffer.from(hex, 'hex') };
        } else search = { kind: 'name', q };
      }
      return listCustomers(tx, access, parsed.data, search, after, limit);
    });
    return shared.customerListSchema.parse({
      items: page.rows.map((r) => ({
        id: r.id,
        name: nameOf(r.fullName ?? r.displayName, r.phoneFull),
        phone: r.phone === null ? null : shared.maskPhone(r.phone),
        tags: r.tags,
        primaryBranch: r.primaryBranch,
        source: r.source,
        tier: r.tier,
        stage: r.stage,
        createdAt: new Date(r.createdAt).toISOString(),
        saleAssignees: r.saleAssignees,
      })),
      nextCursor: page.nextCursor,
    });
  }

  async detail(actor: Actor, id: string): Promise<shared.CustomerDetail> {
    const row = await withTenant(actor.tenantId, async (tx) =>
      detailIn(tx, await permissionsOf(tx, actor.userId), actor.userId, id),
    );
    return maskedDetail(row);
  }

  /** Full numbers for customer.phone.full within customer.view; one audit row (same transaction,
   * before anything is returned) per call that returns at least one number. */
  async revealPhone(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPhoneReveal> {
    if (!shared.customerPhoneRevealBodySchema.safeParse(rawBody ?? {}).success)
      throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const phones = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      if (shared.scopeOf(effective, 'customer.phone.full') === undefined)
        throw new AppException(403, PERMISSION_DENIED);
      const access = customerAccessOf(effective, actor.userId);
      const found = await findPhonesForReveal(tx, access, id);
      if (found.length > 0)
        await this.audit.record(tx, {
          action: 'customer.phone_viewed',
          actor: { kind: 'user', id: actor.userId },
          objectId: id.toLowerCase(),
          ...(context === undefined ? {} : { context }),
        });
      return found;
    });
    return shared.customerPhoneRevealSchema.parse({ customerId: id.toLowerCase(), phones });
  }
}
