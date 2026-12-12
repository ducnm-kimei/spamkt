// S6-05a: parameterised WHERE builder for a segment filter. Customer alias is `c`; only fixed
// SQL blocks, every value goes through a `$n` parameter. The caller runs it inside withTenant.
import { localDayUtcRange } from './booking-time.ts';
import { SEGMENT_FILTER_FIELDS, type SegmentFilterV1 } from './segment-filter.ts';

export function buildSegmentWhere(
  filter: SegmentFilterV1,
  startIndex = 1,
): { sql: string; params: unknown[] } {
  const known: readonly string[] = SEGMENT_FILTER_FIELDS;
  for (const key of Object.keys(filter)) {
    if (!known.includes(key)) throw new RangeError('unknown segment filter field');
  }
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${startIndex + params.length - 1}`;
  };
  const parts = ['c.merged_into_id IS NULL'];
  const tag = (not: boolean, ids: string[]) =>
    `${not ? 'NOT ' : ''}EXISTS (SELECT 1 FROM customer_tags t WHERE t.tenant_id = c.tenant_id AND t.customer_id = c.id AND t.tag_id = ANY(${add(ids)}::uuid[]))`;
  const startOf = (d: string) => new Date(localDayUtcRange(d)[0]).toISOString();
  const endOf = (d: string) => new Date(localDayUtcRange(d)[1]).toISOString();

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
    const base = 'FROM appointments ap WHERE ap.tenant_id = c.tenant_id AND ap.customer_id = c.id';
    if (filter.appointment.kind === 'never') parts.push(`NOT EXISTS (SELECT 1 ${base})`);
    else {
      const a = add(startOf(filter.appointment.from));
      const b = add(endOf(filter.appointment.to));
      parts.push(
        `EXISTS (SELECT 1 ${base} AND ap.status = 'completed' AND ap.starts_at >= ${a}::timestamptz AND ap.starts_at < ${b}::timestamptz)`,
      );
    }
  }
  return { sql: parts.join(' AND '), params };
}
