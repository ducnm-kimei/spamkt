// S2-13: inbox conversation reads (list, detail, unassigned counter). Every function runs inside
// the caller's withTenant; RLS decides the tenant. Scope only through conversationScopeWhere /
// scopePredicate (fail closed), in SQL before pagination. Names leave here masked (rowOf); the
// preview and the phone are raw: the service masks them (phoneFull) and audits full phones.
// Explicit projections only.
import {
  type ConversationStatus,
  customerListName,
  INBOX_PAGE_MAX_LIMIT,
  maskPhonesInText,
  type Scope,
  UNREAD_COUNT_CAP,
  needsReconnect,
} from '@spamkt/shared';
import { and, desc, eq, type SQL, sql, type SQLWrapper } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import {
  branches,
  channelAccounts,
  conversationReads,
  conversations,
  customers,
} from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import {
  foundInScope,
  type ScopedResource,
  scopedNotFound,
  type ScopeAccess,
  scopePredicate,
} from '../rbac/scope-sql.js';
import {
  CONVERSATION_BRANCH,
  type ConversationAccess,
  conversationScopeWhere,
  sendScopeWhere,
  unassignedUserThread,
} from './conversation-scope.js';
import { encodeInboxCursor, type InboxCursor } from './inbox-cursor.js';
import { CUSTOMER_RESOURCE } from '../customer/customer-scope.js';

// Brainstorm decision 7: customer.phone.full via branch membership (ADR 0003 M6) or any assignee kind.
export const CUSTOMER_PHONE_RESOURCE: ScopedResource = CUSTOMER_RESOURCE;
type QueueFilter = 'unassigned' | 'exclude';
export interface InboxListOptions {
  // S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2: same scoped WHERE.
  slaMinutes: number | null;
  filters: {
    channelAccountId?: string;
    status?: ConversationStatus;
    queue?: QueueFilter;
    sla?: 'overdue';
    // S3-17a; US-INB-17; brainstorm §3.1; invariants 1, 2: same scoped WHERE, before the cursor.
    unread?: true;
    assigneeUserId?: string;
    /** Text in the shown name or the last message preview; a query with a digit needs the full-phone view. */
    q?: string;
    /** customerScope: the caller's verified customer.view (the service refuses without it). */
    tag?: { id: string; customerScope: ScopeAccess };
  };
  after?: InboxCursor;
  /** Integer 1..INBOX_PAGE_MAX_LIMIT, else RangeError. */
  limit: number;
}
// 'exclude' (tab "Của tôi") keeps the chat.view part only; 'unassigned' narrows to the queue tab.
function inboxScopeWhere(access: ConversationAccess, queue: QueueFilter | undefined): SQL {
  if (queue === 'unassigned') return and(conversationScopeWhere(access), unassignedUserThread)!;
  if (queue === 'exclude') return conversationScopeWhere({ ...access, queue: undefined });
  return conversationScopeWhere(access);
}
// No UI branch filter: the flag is about the customer, not the listed branch. A group has no
// customer: only scope `all` (scopePredicate still fails closed on a malformed Scope).
export function phoneFullSql(access: ConversationAccess, phone: Scope | undefined): SQL<boolean> {
  const covers = scopePredicate(CUSTOMER_PHONE_RESOURCE, { userId: access.userId, scope: phone });
  const group = phone?.all === true ? covers : sql`false`;
  return sql<boolean>`CASE WHEN ${conversations.threadType} = 'group' THEN ${group}
    WHEN ${covers} THEN true ELSE false END`;
}
// S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2, 7: compare on the DB clock.
const overdueSql = (minutes: number | null): SQL<boolean> =>
  minutes === null
    ? sql<boolean>`false`
    : sql<boolean>`(${conversations.awaitingReplySince} IS NOT NULL
      AND ${conversations.awaitingReplySince} <= now() - make_interval(mins => ${minutes}::int))`;
// ERD decision 20: the caller's own unread inbound, unmerged, not recalled, after the read
// marker. Shared by unreadCount and the S3-17a unread filter (needs the conversation_reads join).
const unreadMessageWhere = sql`m.tenant_id = ${conversations.tenantId}
  AND m.conversation_id = ${conversations.id}
  AND m.merged_into_id IS NULL AND m.direction = 'inbound' AND m.recalled_at IS NULL
  AND m.sent_at > COALESCE(${conversationReads.lastReadAt}, '-infinity'::timestamptz)`;
// S15-20: the unread filter is `(EXISTS (...)) IS TRUE` for the same reason as inSet: a bare EXISTS is
// pulled up into a semi-join over messages whose order follows row estimates (rescans, p95 > 300 ms).
// S3-17a; US-INB-17; brainstorm §3.1; invariants 1, 2: a group (customer_id null) never matches.
const assigneeWhere = (userId: string) => sql`EXISTS (SELECT 1 FROM customer_assignees a
  WHERE a.tenant_id = ${conversations.tenantId} AND a.customer_id = ${conversations.customerId}
    AND a.user_id = ${userId}::uuid)`;
// S3-17k: `(x IN (uncorrelated subquery)) IS TRUE`: the set is computed ONCE into a hashed SubPlan,
// one hash probe per row. `IS TRUE` keeps the planner from pulling the IN up into a semi-join, whose
// join order follows row estimates (over unanalyzed rows, 1-row guesses turned into per-row
// rescans: 15 s statement_timeout in the perf serial test). Same result as a plain IN in a WHERE.
const inSet = (id: SQLWrapper, set: SQL) => sql`((${id}) IN (${set})) IS TRUE`;
// The customers carrying the tag AND inside the caller's customer.view scope (tags are profile
// data). The subquery's own `customers` shadows the outer join: the scope predicate binds to it.
// CASE fixes the evaluation order (the planner orders ANDed quals by its own cost guesses): the
// scope, whose `assigned` part scans an id array linearly, runs on tagged customers only.
const taggedCustomersInScope = (tag: { id: string; customerScope: ScopeAccess }) => {
  const tagged = inSet(
    customers.id,
    sql`SELECT t.customer_id FROM customer_tags t
      WHERE t.tenant_id = current_setting('app.tenant_id')::uuid AND t.tag_id = ${tag.id}::uuid`,
  );
  return sql`SELECT ${customers.id} FROM ${customers}
    WHERE ${customers.tenantId} = current_setting('app.tenant_id')::uuid
      AND CASE WHEN ${tagged} THEN ${scopePredicate(CUSTOMER_RESOURCE, tag.customerScope)}
        ELSE false END`;
};
// S3-17a/k: a group (customer_id null) never matches.
const tagWhere = (tag: { id: string; customerScope: ScopeAccess }) =>
  inSet(conversations.customerId, taggedCustomersInScope(tag));
// S15-19: the branch name as a correlated sub-select, not a join. An inner join to branches is
// reorderable: over unanalyzed rows the planner drove from branches, walked
// conversations_branch_recent_idx and sorted every conversation before LIMIT (listConversations
// p95 370 ms). conversations.branch_id is NOT NULL and reaches branches through the account
// FK, so the row always exists; with no inner join the list is always driven by conversations
// and its recent index. Tenant predicate repeated (RLS still applies underneath).
const branchNameSql = sql<string>`(SELECT b.name FROM branches b
  WHERE b.tenant_id = ${conversations.tenantId} AND b.id = ${conversations.branchId})`;
// S27-01a: a group's name is the synced channel contact's display name (kind 'group'), else the
// stored title, else null. A sub-select, not a join: the list stays driven by conversations and
// the UNIQUE channel_contacts_account_key gives at most one row. Tenant predicate repeated.
export const groupNameSql = sql<string | null>`COALESCE(NULLIF(btrim((SELECT c.display_name
  FROM channel_contacts c WHERE c.tenant_id = ${conversations.tenantId}
    AND c.channel_account_id = ${conversations.channelAccountId} AND c.kind = 'group'
    AND c.external_id = ${conversations.threadId})), ''), NULLIF(btrim(${conversations.title}), ''))`;
// The spa-entered full name and the customer code are profile data: read (and the name searched)
// only for a customer inside the caller's customer.view scope (no scope given: never).
const inCustomerView = (access: ConversationAccess, scope: Scope) =>
  scopePredicate(CUSTOMER_RESOURCE, { userId: access.userId, scope });
const fullNameSql = (access: ConversationAccess) =>
  access.customerView === undefined
    ? sql<string | null>`NULL::text`
    : sql<string | null>`CASE WHEN ${inCustomerView(access, access.customerView)}
        THEN ${customers.fullName} END`;
// S35-01c: one object, so the scope predicate is evaluated once per row.
type CustomerProfile = { fullName: string | null; code: string | null } | null;
const customerProfileSql = (access: ConversationAccess) =>
  access.customerView === undefined
    ? sql<CustomerProfile>`NULL::jsonb`
    : sql<CustomerProfile>`CASE WHEN ${inCustomerView(access, access.customerView)}
        THEN jsonb_build_object('fullName', ${customers.fullName},
          'code', ${customers.customerCode}) END`;
// The name shown in the list (group title or customer name) or the preview. Both are masked
// for phones only when returned, so a query with a digit matches only rows whose phone the caller may
// see in full (invariant 7): otherwise `0912`, `09123`, ... would reveal a masked number by guessing.
const searchWhere = (q: string, access: ConversationAccess, phone: Scope | undefined) => {
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  // Search every name of the customer, not only the shown one (the Zalo name stays searchable).
  const text = sql`((CASE WHEN ${conversations.threadType} = 'group' THEN ${groupNameSql}
    ELSE concat_ws(E'\\n', ${customers.nickname}, ${customers.displayName}, ${fullNameSql(access)})
    END) ILIKE ${like}
    OR ${conversations.lastMessagePreview} ILIKE ${like})`;
  return /\d/.test(q) ? sql`(${phoneFullSql(access, phone)} AND ${text})` : text;
};
const rowFields = (
  access: ConversationAccess,
  phone: Scope | undefined,
  slaMinutes: number | null,
) => ({
  id: conversations.id,
  branchId: conversations.branchId,
  channelAccountId: conversations.channelAccountId,
  threadType: conversations.threadType,
  customerId: conversations.customerId,
  groupName: groupNameSql,
  // SQL, not bare columns: the list joins customers in raw SQL, so Drizzle cannot type them.
  customerNickname: sql<string | null>`${customers.nickname}`,
  customerZaloName: sql<string | null>`${customers.displayName}`,
  customerProfile: customerProfileSql(access),
  // S26-02c: the stored copy's key only (a refreshing row keeps it); the service signs it. Never
  // source_url. A sub-select: the UNIQUE key gives at most one row, so the list gains no join.
  avatarKey: sql<string | null>`(SELECT a.storage_key FROM channel_avatars a
    WHERE a.tenant_id = ${conversations.tenantId}
      AND a.channel_account_id = ${conversations.channelAccountId}
      AND a.kind = ${conversations.threadType} AND a.external_id = ${conversations.threadId}
      AND a.storage_key IS NOT NULL)`,
  status: conversations.status,
  awaitingReplySince: conversations.awaitingReplySince,
  slaOverdue: overdueSql(slaMinutes).mapWith(Boolean),
  lastMessageAt: conversations.lastMessageAt,
  lastMessagePreview: conversations.lastMessagePreview,
  lastMessageDirection: conversations.lastMessageDirection,
  // Capped at UNREAD_COUNT_CAP.
  unreadCount: sql<number>`(SELECT count(*)::int FROM (SELECT 1 FROM messages m
    WHERE ${unreadMessageWhere} LIMIT ${UNREAD_COUNT_CAP}) u)`.mapWith(Number),
  phoneFull: phoneFullSql(access, phone).mapWith(Boolean),
});

/** `table.tenant_id = tenant AND table.id = id`: every join stays inside the row's tenant. */
const sameTenant = (
  table: { tenantId: AnyPgColumn; id: AnyPgColumn },
  id: AnyPgColumn,
  tenant: AnyPgColumn = conversations.tenantId,
) => and(eq(table.tenantId, tenant), eq(table.id, id));
// The caller's own read marker only.
const readJoin = (userId: string) => sql`${conversationReads.tenantId} = ${conversations.tenantId}
  AND ${conversationReads.conversationId} = ${conversations.id}
  AND ${conversationReads.userId} = ${userId}`;

type Selected = Omit<Awaited<ReturnType<typeof buildConversationListQuery>>[number], 'cursorAt'>;
// The name schema's limit, in code points (a code prefix or a phone mask can lengthen a name).
const cutName = (name: string | null) => (name === null ? null : [...name].slice(0, 2000).join(''));
// S35-01c: `name` is the label of the list rule (customerListName: alias, else `<code> - <name>`,
// else full or Zalo name) and `avatarName` its name part, for initials; a group has its group
// name in both. Phones in a name are masked unless phoneFull, never inside the code.
function namesOf(r: Selected) {
  const mask = (text: string) => (r.phoneFull ? text : maskPhonesInText(text));
  if (r.threadType === 'group') {
    const group = r.groupName === null ? null : mask(r.groupName);
    return { label: group, baseName: group };
  }
  return customerListName(
    {
      nickname: r.customerNickname,
      fullName: r.customerProfile?.fullName,
      displayName: r.customerZaloName,
      customerCode: r.customerProfile?.code,
    },
    mask,
  );
}
const rowOf = (r: Selected) => {
  const { label, baseName } = namesOf(r);
  return {
    id: r.id,
    branchId: r.branchId,
    branchName: r.branchName,
    channelAccountId: r.channelAccountId,
    threadType: r.threadType,
    customerId: r.customerId,
    name: cutName(label),
    avatarName: cutName(baseName),
    avatarKey: r.avatarKey,
    status: r.status,
    awaitingReplySince: r.awaitingReplySince?.toISOString() ?? null,
    slaOverdue: r.slaOverdue,
    lastMessageAt: r.lastMessageAt.toISOString(),
    lastMessagePreview: r.lastMessagePreview,
    lastMessageDirection: r.lastMessageDirection,
    unreadCount: r.unreadCount,
    phoneFull: r.phoneFull,
  };
};
export type ConversationRow = ReturnType<typeof rowOf>;

// One index probe per row: with no statistics the planner expects one conversation and otherwise
// joins against every customer of the tenant for each row (quadratic). OFFSET 0 keeps it lateral.
const customerOfRow = sql`LATERAL (SELECT * FROM ${customers}
  WHERE ${customers.tenantId} = ${conversations.tenantId}
    AND ${customers.id} = ${conversations.customerId} OFFSET 0) AS "customers"`;

// The inner OFFSET 0 keeps user_id out of the index choice: the lookup goes by conversation (a few
// readers), never through every marker of the caller.
const readOfRow = (userId: string) => sql`LATERAL (SELECT * FROM (SELECT * FROM ${conversationReads}
    WHERE ${conversationReads.tenantId} = ${conversations.tenantId}
      AND ${conversationReads.conversationId} = ${conversations.id} OFFSET 0) AS "conversation_reads"
  WHERE ${conversationReads.userId} = ${userId}) AS "conversation_reads"`;

/** The list query, not awaited (the perf test EXPLAINs exactly this). */
export function buildConversationListQuery(
  tx: Tx,
  access: ConversationAccess,
  phone: Scope | undefined,
  { filters, after, limit, slaMinutes }: InboxListOptions,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > INBOX_PAGE_MAX_LIMIT) {
    throw new RangeError(`Inbox limit must be an integer from 1 to ${INBOX_PAGE_MAX_LIMIT}`);
  }
  const { channelAccountId, status, queue, assigneeUserId, tag } = filters;
  return tx
    .select({
      ...rowFields(access, phone, slaMinutes),
      branchName: branchNameSql,
      // Microseconds: a JS Date would lose them and skip or repeat rows between pages.
      cursorAt: sql<string>`to_char(${conversations.lastMessageAt} AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(conversations)
    .leftJoin(customerOfRow, sql`true`)
    .leftJoin(readOfRow(access.userId), sql`true`)
    .where(
      and(
        inboxScopeWhere(access, queue),
        filters.sla === 'overdue' ? overdueSql(slaMinutes) : undefined,
        channelAccountId === undefined
          ? undefined
          : eq(conversations.channelAccountId, channelAccountId),
        status === undefined ? undefined : eq(conversations.status, status),
        filters.unread === true
          ? sql`(EXISTS (SELECT 1 FROM messages m WHERE ${unreadMessageWhere})) IS TRUE`
          : undefined,
        assigneeUserId === undefined ? undefined : assigneeWhere(assigneeUserId),
        filters.q === undefined ? undefined : searchWhere(filters.q, access, phone),
        tag === undefined ? undefined : tagWhere(tag),
        after === undefined
          ? undefined
          : sql`(${conversations.lastMessageAt}, ${conversations.id})
              < (${after.at}::timestamptz, ${after.id}::uuid)`,
      ),
    )
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(limit + 1);
}

export async function listConversations(
  tx: Tx,
  access: ConversationAccess,
  phone: Scope | undefined,
  options: InboxListOptions,
): Promise<{ rows: ConversationRow[]; nextCursor: string | null }> {
  const rows = await buildConversationListQuery(tx, access, phone, options);
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  const more = rows.length > options.limit && last !== undefined;
  const nextCursor = more ? encodeInboxCursor(last.cursorAt, last.id) : null;
  return { rows: page.map(rowOf), nextCursor };
}
// Sending answers 409 CHANNEL_ACCOUNT_REMOVED for such an account (send/outbound.repository.ts).
const accountRemoved = sql<boolean>`${channelAccounts.lifecycle} = 'removed'`;

/** Same scope as the list (no tab filter); out of scope, another tenant's or malformed: 404.
 * `send` (the caller's verified chat.send Scope) and `queueReach` (queueReachOf, S3-06a) only
 * compute the display flag `canSend`. */
export async function findConversationDetail(
  tx: Tx,
  access: ConversationAccess,
  phone: Scope | undefined,
  id: string,
  send: Scope | undefined,
  queueReach?: Scope,
  recalled?: Scope,
  slaMinutes: number | null = null,
) {
  if (!z.uuid().safeParse(id).success) throw scopedNotFound();
  // The send message route's own predicate (queueOutboundMessage: chat.send, or the unassigned
  // queue of the queue reach); no branch filter.
  const canSend: SQL =
    send === undefined
      ? sql<boolean>`false`
      : sendScopeWhere({ userId: access.userId, send, queueReach });
  const canViewRecalled: SQL =
    recalled === undefined
      ? sql<boolean>`false`
      : scopePredicate(CONVERSATION_BRANCH, { userId: access.userId, scope: recalled });
  const rows = await tx
    .select({
      ...rowFields(access, phone, slaMinutes),
      branchName: branches.name,
      statusAt: conversations.statusAt,
      canSend: canSend.mapWith(Boolean),
      canViewRecalled: canViewRecalled.mapWith(Boolean),
      channelAccountDisplayName: channelAccounts.displayName,
      channelAccountRemoved: accountRemoved.mapWith(Boolean),
      channelAccountState: channelAccounts.sessionState,
      channelAccountReason: channelAccounts.statusReason,
      // S6-06d: boolean only; opt-out is per customer lineage, tenant-wide.
      customerOptedOut: sql<boolean>`EXISTS (SELECT 1 FROM opt_outs o
        WHERE o.tenant_id = ${conversations.tenantId} AND o.status = 'opted_out'
          AND o.customer_id IN (SELECT k.id FROM customers k
            WHERE k.tenant_id = ${conversations.tenantId}
              AND coalesce(k.merged_into_id, k.id) = coalesce(${customers.mergedIntoId}, ${customers.id})))`.mapWith(
        Boolean,
      ),
      // The earliest `phone` identity (E.164), unmasked.
      phone: sql<string | null>`(SELECT i.value FROM customer_identities i
        WHERE i.tenant_id = ${conversations.tenantId}
          AND i.customer_id = ${conversations.customerId}
          AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1)`,
    })
    .from(conversations)
    .innerJoin(branches, sameTenant(branches, conversations.branchId))
    .innerJoin(channelAccounts, sameTenant(channelAccounts, conversations.channelAccountId))
    .leftJoin(customers, sameTenant(customers, conversations.customerId))
    .leftJoin(conversationReads, readJoin(access.userId))
    .where(and(eq(conversations.id, id), conversationScopeWhere(access)))
    .limit(1);
  const r = foundInScope(rows);
  const extra = {
    channelAccountDisplayName: r.channelAccountDisplayName,
    customerOptedOut: r.customerOptedOut,
  };
  const flags = {
    canSend: r.canSend,
    canViewRecalled: r.canViewRecalled,
    channelAccountRemoved: r.channelAccountRemoved,
    channelAccountNeedsReconnect: needsReconnect(r.channelAccountState, r.channelAccountReason),
  };
  return { ...rowOf(r), ...extra, ...flags, statusAt: r.statusAt.toISOString(), phone: r.phone };
}
export type ConversationDetailRow = Awaited<ReturnType<typeof findConversationDetail>>;

/** The list/detail `phoneFull` flag of one conversation (same scope, same rule); else 404. */
export async function findConversationPhoneFull(
  tx: Tx,
  access: ConversationAccess,
  phone: Scope | undefined,
  id: string,
): Promise<boolean> {
  if (!z.uuid().safeParse(id).success) throw scopedNotFound();
  const rows = await tx
    .select({ phoneFull: phoneFullSql(access, phone).mapWith(Boolean) })
    .from(conversations)
    .leftJoin(customers, sameTenant(customers, conversations.customerId))
    .where(and(eq(conversations.id, id), conversationScopeWhere(access)))
    .limit(1);
  return foundInScope(rows).phoneFull;
}

/** Tab "Chưa phân công": unassigned user threads in scope (UI branch filter included), capped. */
export async function countUnassigned(tx: Tx, access: ConversationAccess): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS "n" FROM (
    SELECT 1 FROM conversations WHERE ${conversationScopeWhere(access)} AND ${unassignedUserThread}
    LIMIT ${UNREAD_COUNT_CAP}) q`);
  return Number(rows[0]!.n);
}
