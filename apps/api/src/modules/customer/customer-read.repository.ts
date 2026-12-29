// S3-10a: explicit scoped reads inside the caller's withTenant; three queries per nonempty page.
import * as shared from '@spamkt/shared';
import { CUSTOMER_PAGE_MAX, type CustomerListItem, type CustomerListQuery } from '@spamkt/shared';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { customers } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { type ConversationAccess, conversationScopeWhere } from '../chat/conversation-scope.js';
import { encodeInboxCursor, type InboxCursor } from '../chat/inbox-cursor.js';
import { foundInScope, scopedNotFound, scopePredicate } from '../rbac/scope-sql.js';
import * as scope from './customer-scope.js';

export type CustomerSearch =
  | { kind: 'none' }
  | { kind: 'name'; q: string }
  | { kind: 'alias'; q: string }
  | { kind: 'phone'; bidx: Buffer | null }
  // A phone search after its one-row lookup (listCustomers): the planner sees a constant id.
  | { kind: 'id'; id: string };
type Filters = Pick<CustomerListQuery, 'source' | 'tier' | 'stage' | 'tagId' | 'assigneeUserId'>;
type Row = Omit<
  CustomerListItem,
  'name' | 'avatarName' | 'tags' | 'saleAssignees' | 'createdAt' | 'avatarUrl'
> & {
  customerCode: string | null;
  fullName: string | null;
  displayName: string | null;
  nickname: string | null;
  phoneFull: boolean;
  createdAt: string;
  cursorAt: string;
};
type TagRow = CustomerListItem['tags'][number] & { customerId: string };
type SaleRow = CustomerListItem['saleAssignees'][number] & { customerId: string };
function searchWhere(search: CustomerSearch) {
  if (search.kind === 'none') return undefined;
  if (search.kind === 'id') return sql`${customers.id} = ${search.id}::uuid`;
  if (search.kind === 'phone')
    return search.bidx === null
      ? sql`false`
      : sql`EXISTS (
    SELECT 1 FROM customer_identities i WHERE i.tenant_id = ${customers.tenantId}
      AND i.customer_id = ${customers.id} AND i.kind = 'phone' AND i.value_bidx = ${search.bidx})`;
  const folded = sql`customer_name_fold(${search.q})`;
  const escaped = sql`replace(replace(replace(${folded}, chr(92), chr(92) || chr(92)), '%', chr(92) || '%'), '_', chr(92) || '_')`;
  // The start of any word of the name or of the alias.
  const matches = (column: typeof customers.nameFold | typeof customers.nicknameFold) =>
    sql`(${column} ~>=~ ${folded} AND ${column} ~<~ (${folded} || chr(1114111)))
    OR ${column} LIKE ('% ' || ${escaped} || '%')`;
  if (search.kind === 'alias') return sql`(${matches(customers.nicknameFold)})`;
  return sql`(${matches(customers.nameFold)} OR ${matches(customers.nicknameFold)})`;
}
/** SQL, not executed: the serial benchmark EXPLAINs this exact production query. */
export function buildCustomerListQuery(
  _tx: Tx,
  access: scope.CustomerAccess,
  f: Filters,
  search: CustomerSearch,
  after: InboxCursor | undefined,
  limit: number,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > CUSTOMER_PAGE_MAX)
    throw new RangeError('Customer limit must be from 1 to 50');
  const where = and(
    scope.notMerged,
    scope.customerScopeWhere(access),
    searchWhere(search),
    f.source === undefined ? undefined : eq(customers.source, f.source),
    f.tier === undefined ? undefined : eq(customers.tier, f.tier),
    f.stage === undefined ? undefined : eq(customers.stage, f.stage),
    f.tagId === undefined
      ? undefined
      : // Tag rows first (an uncorrelated InitPlan), then customers by primary key: an EXISTS lets the
        // planner walk customers by recency and probe per row (slow without statistics).
        sql`customers.id = ANY (ARRAY(SELECT t.customer_id FROM customer_tags t
      WHERE t.tenant_id = current_setting('app.tenant_id')::uuid
        AND t.tag_id = ANY(${sql.param(f.tagId)}::uuid[])))`,
    f.assigneeUserId === undefined
      ? undefined
      : sql`EXISTS (SELECT 1 FROM customer_assignees a
      WHERE a.tenant_id = customers.tenant_id AND a.customer_id = customers.id AND a.user_id = ${f.assigneeUserId})`,
    after === undefined
      ? undefined
      : sql`(customers.created_at, customers.id) < (${after.at}::timestamptz, ${after.id}::uuid)`,
  );
  // No branch column: a customer belongs to the tenant, not to a branch (S15-07, ADR 0003 M19).
  return sql`SELECT customers.id, customers.full_name AS "fullName", customers.display_name AS "displayName",
      customers.nickname, customers.customer_code AS "customerCode", customers.source, customers.tier,
      customers.stage, customers.created_at AS "createdAt",
      ${scope.phoneFullOf(access)} AS "phoneFull",
      (SELECT i.value FROM customer_identities i WHERE i.tenant_id = customers.tenant_id
        AND i.customer_id = customers.id AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) AS phone,
      to_char(customers.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
    FROM customers
    WHERE ${where} ORDER BY customers.created_at DESC, customers.id DESC LIMIT ${limit + 1}`;
}
/** The customer behind a full-phone blind index (unique per tenant), or undefined. Looked up on its
 * own: as an EXISTS inside the page query the planner may walk customers by recency and probe
 * identities per row, which timed out on 100k customers without statistics (S3-10 task gate). */
async function customerIdByPhone(tx: Tx, bidx: Buffer): Promise<string | undefined> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT customer_id AS id
    FROM customer_identities WHERE tenant_id = current_setting('app.tenant_id')::uuid
      AND kind = 'phone' AND value_bidx = ${bidx}`);
  return rows[0]?.id;
}
/** S26-02c: per customer, the storage key of the newest stored Zalo avatar copy (any account of the
 * tenant; a merge moves the identities to the kept customer). One statement per page, never per
 * row; ties on `fetched_at` go to the lower row id. The service signs the keys after the tx. */
export async function findCustomerAvatarKeys(
  tx: Tx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  if (ids.length === 0) return keys;
  const { rows } = await tx.execute<{ customerId: string; storageKey: string }>(sql`
    SELECT DISTINCT ON (i.customer_id) i.customer_id AS "customerId", a.storage_key AS "storageKey"
    FROM customer_identities i
    JOIN channel_avatars a ON a.tenant_id = i.tenant_id
      AND a.channel_account_id = i.channel_account_id AND a.kind = 'user' AND a.external_id = i.value
    WHERE i.tenant_id = current_setting('app.tenant_id')::uuid AND i.kind = 'zalo_uid'
      AND i.customer_id = ANY(${sql.param([...ids])}::uuid[]) AND a.storage_key IS NOT NULL
    ORDER BY i.customer_id, a.fetched_at DESC NULLS LAST, a.id`);
  for (const r of rows) keys.set(r.customerId, r.storageKey);
  return keys;
}
export async function listCustomers(...args: Parameters<typeof buildCustomerListQuery>) {
  const [tx, access, filters, search, after, limit] = args;
  let resolved = search;
  if (search.kind === 'phone' && search.bidx !== null) {
    const id = await customerIdByPhone(tx, search.bidx);
    if (id === undefined) return { rows: [], nextCursor: null };
    resolved = { kind: 'id', id };
  }
  const { rows: page } = await tx.execute<Row>(
    buildCustomerListQuery(tx, access, filters, resolved, after, limit),
  );
  const head = page.slice(0, limit);
  const last = head.at(-1);
  const nextCursor =
    page.length > limit && last !== undefined ? encodeInboxCursor(last.cursorAt, last.id) : null;
  if (head.length === 0) return { rows: [], nextCursor };
  const ids = sql.param(head.map((r) => r.id));
  const { rows: tags } = await tx.execute<TagRow>(sql`
    SELECT t.customer_id AS "customerId", d.id, d.name, d.color FROM customer_tags t
      JOIN customer_tag_defs d ON d.tenant_id = t.tenant_id AND d.id = t.tag_id
      WHERE t.customer_id = ANY(${ids}::uuid[]) ORDER BY d.name`);
  const { rows: sales } = await tx.execute<SaleRow>(sql`
    SELECT a.customer_id AS "customerId", u.id AS "userId", u.full_name AS name FROM customer_assignees a
      JOIN users u ON u.tenant_id = a.tenant_id AND u.id = a.user_id
      WHERE a.customer_id = ANY(${ids}::uuid[]) AND a.kind = 'sale' ORDER BY a.created_at, a.user_id`);
  return {
    rows: head.map((row) => ({
      ...row,
      tags: tags
        .filter((t) => t.customerId === row.id)
        .map(({ id, name, color }) => ({ id, name, color })),
      saleAssignees: sales
        .filter((s) => s.customerId === row.id)
        .map(({ userId, name }) => ({ userId, name })),
    })),
    nextCursor,
  };
}

// S3-10b: one profile, raw (the service masks). Every query runs under RLS in the caller's tx.
type Detail = shared.CustomerDetail;
type Raw<K extends keyof Detail> = Omit<
  Detail,
  K | 'customFields' | 'createdAt' | 'updatedAt' | 'optedOutAt' | 'avatarUrl'
> & {
  customFields: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  optedOutAt: string | null;
};
export type IdentityRow = {
  kind: 'zalo' | 'phone';
  id: string;
  channelAccountId: string | null;
  channelAccountName: string | null;
  zaloName: string | null;
  value: string | null;
};
type Main = Raw<'mergedFromId' | 'assignees' | 'tags' | 'identities' | 'conversations'> & {
  phoneFull: boolean;
};
const list = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;

/** The profile of `id`, or of the customer it was merged into (one step), in customer.view;
 * 404 for a malformed id, another tenant's, out of scope or still merged. `edit`: the
 * customer.edit display flag; `chat` undefined (no chat.view/queue): no conversations. */
export async function findCustomerDetail(
  tx: Tx,
  access: scope.CustomerAccess,
  id: string,
  edit: shared.Scope | undefined,
  chat: ConversationAccess | undefined,
) {
  if (!z.uuid().safeParse(id).success) throw scopedNotFound();
  // Routing only, never returned: a merged id outside the scope is the same 404.
  const hop = foundInScope(
    await list<{ id: string; into: string | null }>(
      tx,
      sql`SELECT id, merged_into_id AS "into" FROM customers WHERE id = ${id}`,
    ),
  );
  const kept = hop.into ?? hop.id;
  const canEdit = scopePredicate(scope.CUSTOMER_RESOURCE, { userId: access.userId, scope: edit });
  const main = foundInScope(
    await list<Main>(
      tx,
      sql`SELECT customers.id, customers.version, customers.full_name AS "fullName",
      customers.display_name AS "displayName", customers.nickname,
      customers.customer_code AS "customerCode", (SELECT i.value FROM customer_identities i
        WHERE i.tenant_id = customers.tenant_id AND i.customer_id = customers.id AND i.kind = 'phone'
        ORDER BY i.created_at, i.id LIMIT 1) AS phone,
      to_char(customers.birth_date, 'YYYY-MM-DD') AS "birthDate", customers.gender,
      customers.address, customers.source, customers.tier, customers.stage,
      customers.custom_fields AS "customFields", customers.created_at AS "createdAt",
      customers.updated_at AS "updatedAt",
      ${scope.phoneFullOf(access)} AS "phoneFull", ${canEdit} AS "canEdit",
      ${scope.phoneFullOf(access)} AS "canRevealPhone",
      (oo.changed_at IS NOT NULL) AS "optedOut", oo.changed_at AS "optedOutAt",
      oo.source AS "optOutSource"
    FROM customers
    LEFT JOIN LATERAL (SELECT o.changed_at, o.source FROM opt_outs o
      WHERE o.tenant_id = customers.tenant_id AND o.status = 'opted_out'
        AND o.customer_id IN (SELECT k.id FROM customers k WHERE k.tenant_id = customers.tenant_id
          AND coalesce(k.merged_into_id, k.id) = customers.id)
      ORDER BY o.changed_at DESC LIMIT 1) oo ON true
    WHERE customers.id = ${kept} AND ${scope.notMerged} AND ${scope.customerScopeWhere(access)}`,
    ),
  );
  const assignees = await list<Detail['assignees'][number]>(
    tx,
    sql`
    SELECT u.id AS "userId", u.full_name AS name, a.kind FROM customer_assignees a
      JOIN users u ON u.tenant_id = a.tenant_id AND u.id = a.user_id
      WHERE a.customer_id = ${kept} ORDER BY a.created_at, a.user_id LIMIT 50`,
  );
  const tags = await list<Detail['tags'][number]>(
    tx,
    sql`
    SELECT d.id, d.name, d.color, d.archived_at IS NOT NULL AS archived FROM customer_tags t
      JOIN customer_tag_defs d ON d.tenant_id = t.tenant_id AND d.id = t.tag_id
      WHERE t.customer_id = ${kept} ORDER BY d.name, d.id LIMIT 100`,
  );
  // Never a Zalo identity's value (the uid) nor a blind index.
  const identities = await list<IdentityRow>(
    tx,
    sql`
    SELECT CASE i.kind WHEN 'zalo_uid' THEN 'zalo' ELSE 'phone' END AS kind, i.id,
      i.channel_account_id AS "channelAccountId", ca.display_name AS "channelAccountName",
      i.display_name AS "zaloName", CASE WHEN i.kind = 'phone' THEN i.value END AS value
    FROM customer_identities i
      LEFT JOIN channel_accounts ca ON ca.tenant_id = i.tenant_id AND ca.id = i.channel_account_id
    WHERE i.customer_id = ${kept} ORDER BY i.created_at, i.id LIMIT 50`,
  );
  const conversations =
    chat === undefined
      ? []
      : await list<Detail['conversations'][number]>(
          tx,
          sql`
    SELECT conversations.id, conversations.branch_id AS "branchId", conversations.status,
      conversations.channel_account_id AS "channelAccountId", conversations.last_message_at AS "lastMessageAt"
    FROM conversations WHERE conversations.customer_id = ${kept}
      AND conversations.thread_type = 'user' AND ${conversationScopeWhere(chat)}
    ORDER BY conversations.last_message_at DESC, conversations.id DESC LIMIT 50`,
        );
  const mergedFromId = kept === hop.id ? null : hop.id;
  return { ...main, mergedFromId, assignees, tags, identities, conversations };
}

/** Phone identities of `id` within customer.view AND customer.phone.full; merged or outside: 404. */
export async function findPhonesForReveal(tx: Tx, access: scope.CustomerAccess, id: string) {
  if (!z.uuid().safeParse(id).success) throw scopedNotFound();
  const found = foundInScope(
    await list<{ id: string }>(
      tx,
      sql`SELECT customers.id FROM customers
    WHERE customers.id = ${id} AND ${scope.notMerged} AND ${scope.customerScopeWhere(access)}
      AND ${scope.phoneFullOf(access)}`,
    ),
  );
  return list<{ identityId: string; value: string }>(
    tx,
    sql`
    SELECT i.id AS "identityId", i.value FROM customer_identities i
    WHERE i.customer_id = ${found.id} AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 20`,
  );
}

/** S18-07a: names and raw phones of up to 200 ids inside customer.view; unknown, merged or
 * out-of-scope ids are simply absent (the service reorders and masks). */
export async function lookupCustomers(
  tx: Tx,
  access: scope.CustomerAccess,
  ids: readonly string[],
) {
  return list<{
    id: string;
    fullName: string | null;
    displayName: string | null;
    nickname: string | null;
    customerCode: string | null;
    phone: string | null;
  }>(
    tx,
    sql`SELECT customers.id, customers.full_name AS "fullName", customers.display_name AS "displayName",
      customers.nickname, customers.customer_code AS "customerCode",
      (SELECT i.value FROM customer_identities i WHERE i.tenant_id = customers.tenant_id
        AND i.customer_id = customers.id AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) AS phone
    FROM customers
    WHERE customers.id = ANY(${sql.param([...ids])}::uuid[]) AND ${scope.notMerged}
      AND ${scope.customerScopeWhere(access)}`,
  );
}
