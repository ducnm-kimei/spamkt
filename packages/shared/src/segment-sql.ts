// S6-05a: parameterised WHERE builder for a segment filter. Customer alias is `c`; only fixed
// SQL blocks, every value goes through a `$n` parameter. The caller runs it inside withTenant.
import { localDayUtcRange } from './booking-time.ts';
import {
  hasSegmentConditions,
  SEGMENT_FILTER_FIELDS,
  type SegmentFilter,
} from './segment-filter.ts';

// Id-list subqueries name the tenant this way, never through `c.tenant_id`: a subquery that refers to
// the outer row runs again for every customer (statement_timeout on an uploaded list).
const TENANT = "current_setting('app.tenant_id')::uuid";

export type SegmentParts = {
  guard: string;
  cond: string;
  include: string | null;
  exclude: string | null;
  params: unknown[];
};

export function buildSegmentParts(filter: SegmentFilter, startIndex = 1): SegmentParts {
  const known: readonly string[] = SEGMENT_FILTER_FIELDS;
  for (const key of Object.keys(filter)) {
    if (!known.includes(key)) throw new RangeError('unknown segment filter field');
  }
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${startIndex + params.length - 1}`;
  };
  const parts: string[] = [];
  const onlyIncluded = filter.onlyIncluded === true;
  if (onlyIncluded && hasSegmentConditions(filter)) {
    throw new RangeError('onlyIncluded excludes conditions');
  }
  const tag = (not: boolean, ids: string[]) =>
    `${not ? 'NOT ' : ''}EXISTS (SELECT 1 FROM customer_tags t WHERE t.tenant_id = c.tenant_id AND t.customer_id = c.id AND t.tag_id = ANY(${add(ids)}::uuid[]))`;
  const startOf = (d: string) => new Date(localDayUtcRange(d)[0]).toISOString();
  const endOf = (d: string) => new Date(localDayUtcRange(d)[1]).toISOString();

  if (filter.importId) {
    // Uploaded by the spa on purpose, so friend-list customers count (invariant 6 names the source).
    parts.push(
      `c.id IN (SELECT COALESCE(m.merged_into_id, m.id) FROM customer_import_rows r JOIN customers m ON m.tenant_id = r.tenant_id AND m.id = r.customer_id WHERE r.tenant_id = ${TENANT} AND r.import_id = ${add(filter.importId)}::uuid AND r.applied_at IS NOT NULL)`,
    );
  } else if (!onlyIncluded) {
    if (filter.tagIdsAny) parts.push(tag(false, filter.tagIdsAny));
    if (filter.tagIdsNone) parts.push(tag(true, filter.tagIdsNone));
    if (filter.tiers) parts.push(`c.tier = ANY(${add(filter.tiers)}::text[])`);
    if (filter.stages) parts.push(`c.stage = ANY(${add(filter.stages)}::text[])`);
    if (filter.genders) parts.push(`c.gender = ANY(${add(filter.genders)}::text[])`);
    // S15-15e (invariant 6): friend-list customers (zalo_sync) are reached only when the filter
    // names that source explicitly; a sources list without it already excludes them.
    if (filter.sources) parts.push(`c.source = ANY(${add(filter.sources)}::text[])`);
    else parts.push("c.source <> 'zalo_sync'");
    if (filter.birthMonths) {
      parts.push(`EXTRACT(MONTH FROM c.birth_date) = ANY(${add(filter.birthMonths)}::int[])`);
    }
    if (filter.createdFrom)
      parts.push(`c.created_at >= ${add(startOf(filter.createdFrom))}::timestamptz`);
    if (filter.createdTo) parts.push(`c.created_at < ${add(endOf(filter.createdTo))}::timestamptz`);
    if (filter.sale) {
      const base =
        "EXISTS (SELECT 1 FROM customer_assignees a WHERE a.tenant_id = c.tenant_id AND a.customer_id = c.id AND a.kind = 'sale'";
      if (filter.sale.kind === 'has_sale') parts.push(`${base})`);
      else if (filter.sale.kind === 'no_sale') parts.push(`NOT ${base})`);
      else parts.push(`${base} AND a.user_id = ANY(${add(filter.sale.userIds)}::uuid[]))`);
    }
    if (filter.appointment) {
      const base =
        'FROM appointments ap WHERE ap.tenant_id = c.tenant_id AND ap.customer_id = c.id';
      if (filter.appointment.kind === 'never') parts.push(`NOT EXISTS (SELECT 1 ${base})`);
      else {
        const a = add(startOf(filter.appointment.from));
        const b = add(endOf(filter.appointment.to));
        parts.push(
          `EXISTS (SELECT 1 ${base} AND ap.status = 'completed' AND ap.starts_at >= ${a}::timestamptz AND ap.starts_at < ${b}::timestamptz)`,
        );
      }
    }
  }
  // A listed id may belong to a profile merged after the list was saved: such a row keeps its id
  // with merged_into_id = survivor, and the base guard drops it. Resolve each listed id to its
  // surviving profile (COALESCE(merged_into_id, id), the repo's customer-lineage convention).
  const listed = (ids: string[]) =>
    `c.id IN (SELECT COALESCE(m.merged_into_id, m.id) FROM customers m WHERE m.tenant_id = ${TENANT} AND m.id = ANY(${add(ids)}::uuid[]))`;
  const include = filter.includeCustomerIds ? listed(filter.includeCustomerIds) : null;
  const exclude = filter.excludeCustomerIds ? listed(filter.excludeCustomerIds) : null;
  return {
    guard: 'c.merged_into_id IS NULL',
    cond: onlyIncluded ? 'FALSE' : parts.join(' AND '),
    include,
    exclude,
    params,
  };
}

export function buildSegmentWhere(
  filter: SegmentFilter,
  startIndex = 1,
): { sql: string; params: unknown[] } {
  const { guard, cond, include, exclude, params } = buildSegmentParts(filter, startIndex);
  let sql = include
    ? `${guard} AND ((${cond}) OR (${include} AND c.source <> 'zalo_sync'))`
    : `${guard} AND ${cond}`;
  if (exclude) sql += ` AND NOT (${exclude})`;
  return { sql, params };
}
