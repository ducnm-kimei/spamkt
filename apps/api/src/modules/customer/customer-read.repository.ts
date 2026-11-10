// S3-10a: explicit scoped reads inside the caller's withTenant; three queries per nonempty page.
import { CUSTOMER_PAGE_MAX, type CustomerListItem, type CustomerListQuery } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { customers } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { encodeInboxCursor, type InboxCursor } from '../chat/inbox-cursor.js';
import * as scope from './customer-scope.js';

export type CustomerSearch =
  { kind: 'none' } | { kind: 'name'; q: string } | { kind: 'phone'; bidx: Buffer | null };
type Filters = Pick<CustomerListQuery, 'source' | 'tier' | 'stage' | 'tagId' | 'assigneeUserId'>;
type Row = Omit<CustomerListItem, 'name' | 'tags' | 'saleAssignees' | 'createdAt'> & {
  fullName: string | null;
  displayName: string | null;
  phoneFull: boolean;
  createdAt: string;
  cursorAt: string;
};
type TagRow = CustomerListItem['tags'][number] & { customerId: string };
type SaleRow = CustomerListItem['saleAssignees'][number] & { customerId: string };
function searchWhere(search: CustomerSearch) {
  if (search.kind === 'none') return undefined;
  if (search.kind === 'phone')
    return search.bidx === null
      ? sql`false`
      : sql`EXISTS (
    SELECT 1 FROM customer_identities i WHERE i.tenant_id = ${customers.tenantId}
      AND i.customer_id = ${customers.id} AND i.kind = 'phone' AND i.value_bidx = ${search.bidx})`;
  const folded = sql`customer_name_fold(${search.q})`;
  const escaped = sql`replace(replace(replace(${folded}, chr(92), chr(92) || chr(92)), '%', chr(92) || '%'), '_', chr(92) || '_')`;
  return sql`((${customers.nameFold} ~>=~ ${folded} AND ${customers.nameFold} ~<~ (${folded} || chr(1114111)))
    OR ${customers.nameFold} LIKE ('% ' || ${escaped} || '%'))`;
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
      : sql`EXISTS (SELECT 1 FROM customer_tags t
      WHERE t.tenant_id = customers.tenant_id AND t.customer_id = customers.id
        AND t.tag_id = ANY(${sql.param(f.tagId)}::uuid[]))`,
    f.assigneeUserId === undefined
      ? undefined
      : sql`EXISTS (SELECT 1 FROM customer_assignees a
      WHERE a.tenant_id = customers.tenant_id AND a.customer_id = customers.id AND a.user_id = ${f.assigneeUserId})`,
    after === undefined
      ? undefined
      : sql`(customers.created_at, customers.id) < (${after.at}::timestamptz, ${after.id}::uuid)`,
  );
  return sql`SELECT customers.id, customers.full_name AS "fullName", customers.display_name AS "displayName",
      json_build_object('id', b.id, 'name', b.name) AS "primaryBranch",
      customers.source, customers.tier, customers.stage, customers.created_at AS "createdAt",
      ${scope.phoneFullOf(access)} AS "phoneFull",
      (SELECT i.value FROM customer_identities i WHERE i.tenant_id = customers.tenant_id
        AND i.customer_id = customers.id AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) AS phone,
      to_char(customers.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
    FROM customers JOIN branches b ON b.tenant_id = customers.tenant_id AND b.id = customers.primary_branch_id
    WHERE ${where} ORDER BY customers.created_at DESC, customers.id DESC LIMIT ${limit + 1}`;
}
export async function listCustomers(...args: Parameters<typeof buildCustomerListQuery>) {
  const [tx, , , , , limit] = args;
  const { rows: page } = await tx.execute<Row>(buildCustomerListQuery(...args));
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
