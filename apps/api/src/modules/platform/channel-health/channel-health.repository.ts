// Super Admin channel health reads (S2-18c; US-ADM-07; Q-25 (b); CLAUDE.md invariants 1 (exception
// 3), 2, 7). Runs inside withPlatform (spa_platform, no tenant) and reads ONLY platform_channel_health
// (the sanitized copy kept by channel_health_sync) and the directory columns of tenants (id, slug,
// name, status). No branch, Zalo name, Zalo id, phone, session or customer data is reachable here.
// `asOf` is one server instant per request: drops24h counts recent_drops in (asOf - 24 h, asOf] and
// `unconfirmed` is isProbeUnconfirmed in SQL, so the numbers equal the tenant's own view (S2-12).
import {
  CHANNEL_DROP_WINDOW_MS,
  CHANNEL_PROBE_STALE_MS,
  isProbeUnconfirmed,
  type ChannelStateCounts,
  type PlatformChannelHealthAccount,
  type PlatformChannelHealthOverview,
  type PlatformChannelHealthQuery,
  type PlatformChannelHealthTenant,
  type PlatformChannelHealthTenantQuery,
  type SessionState,
} from '@spamkt/shared';
import { and, asc, desc, eq, gt, ilike, lt, or, type SQL, sql } from 'drizzle-orm';
import { platformChannelHealth as h, tenants } from '../../../db/schema/index.js';
import type { Tx } from '../../../platform/db/index.js';

/** `%`, `_` and `\` of user text are literal in a LIKE pattern (same as the tenants directory). */
const likeEscape = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

const at = (asOf: Date) => sql`${asOf.toISOString()}::timestamptz`;
const before = (asOf: Date, ms: number) =>
  sql`(${at(asOf)} - ${ms}::int * interval '1 millisecond')`;
const drops = (asOf: Date) =>
  sql`cardinality(ARRAY(SELECT d FROM unnest(${h.recentDrops}) d
    WHERE d > ${before(asOf, CHANNEL_DROP_WINDOW_MS)} AND d <= ${at(asOf)}))`;
const unconfirmed = (asOf: Date) =>
  sql`(${h.sessionState} = 'connected' AND (${h.lastProbeAt} IS NULL
    OR ${h.lastProbeAt} < ${before(asOf, CHANNEL_PROBE_STALE_MS)}))`;
const countWhere = (condition: SQL) =>
  sql<number>`(count(*) FILTER (WHERE ${condition}))::int`.mapWith(Number);

const inState = (state: SessionState) => countWhere(sql`${h.sessionState} = ${state}`);

/** The aggregate columns shared by the overview and the tenant list. */
const aggregates = (asOf: Date) => ({
  total: sql<number>`count(*)::int`.mapWith(Number),
  drops24h: sql<number>`COALESCE(sum(${drops(asOf)}), 0)::int`.mapWith(Number),
  unconfirmed: countWhere(unconfirmed(asOf)),
  qrRequired: inState('qr_required'),
  connecting: inState('connecting'),
  connected: inState('connected'),
  disconnected: inState('disconnected'),
  takenOver: inState('taken_over'),
  blocked: inState('blocked'),
});
type Counts = { [K in keyof ReturnType<typeof aggregates>]: number };
const byStateOf = (r: Counts): ChannelStateCounts => ({
  qr_required: r.qrRequired,
  connecting: r.connecting,
  connected: r.connected,
  disconnected: r.disconnected,
  taken_over: r.takenOver,
  blocked: r.blocked,
});

const iso = (v: Date | string | null): string | null =>
  v === null ? null : new Date(v).toISOString();

/** The whole platform at `asOf`, whatever the list filter. */
export async function overview(tx: Tx, asOf: Date): Promise<PlatformChannelHealthOverview> {
  const [row] = await tx.select(aggregates(asOf)).from(h);
  if (row === undefined) throw new Error('an aggregate without GROUP BY returns one row');
  return {
    total: row.total,
    byState: byStateOf(row),
    drops24h: row.drops24h,
    unconfirmed: row.unconfirmed,
  };
}

const having = (filter: PlatformChannelHealthQuery['filter'], asOf: Date): SQL | undefined => {
  if (filter === 'all') return undefined;
  const condition =
    filter === 'unhealthy'
      ? sql`${h.sessionState} <> 'connected' OR ${unconfirmed(asOf)}`
      : filter === 'unconfirmed'
        ? unconfirmed(asOf)
        : sql`${h.sessionState} = ${filter}`;
  return sql`count(*) FILTER (WHERE ${condition}) > 0`;
};

/** Tenants with at least one account, newest tenant first (id desc), filtered and searched. */
export async function listTenants(
  tx: Tx,
  query: PlatformChannelHealthQuery,
  asOf: Date,
): Promise<{ items: PlatformChannelHealthTenant[]; nextCursor: string | null }> {
  const conditions: SQL[] = [];
  if (query.cursor !== undefined) conditions.push(lt(tenants.id, query.cursor));
  if (query.q !== undefined) {
    const pattern = `%${likeEscape(query.q)}%`;
    const match = or(ilike(tenants.name, pattern), ilike(tenants.slug, pattern));
    if (match) conditions.push(match);
  }
  const rows = await tx
    .select({
      tenantId: tenants.id,
      name: tenants.name,
      slug: tenants.slug,
      status: tenants.status,
      lastEventNewest: sql<Date | string | null>`max(${h.lastEventAt})`,
      lastEventOldest: sql<Date | string | null>`min(${h.lastEventAt})`,
      ...aggregates(asOf),
    })
    .from(h)
    .innerJoin(tenants, eq(tenants.id, h.accountTenantId))
    .where(and(...conditions))
    .groupBy(tenants.id, tenants.name, tenants.slug, tenants.status)
    .having(having(query.filter, asOf))
    .orderBy(desc(tenants.id))
    .limit(query.limit + 1);
  const items = rows.slice(0, query.limit).map((r) => ({
    tenantId: r.tenantId,
    name: r.name,
    slug: r.slug,
    status: r.status,
    accounts: r.total,
    byState: byStateOf(r),
    unconfirmed: r.unconfirmed,
    drops24h: r.drops24h,
    lastEventNewest: iso(r.lastEventNewest),
    lastEventOldest: iso(r.lastEventOldest),
  }));
  return { items, nextCursor: rows.length > query.limit ? items.at(-1)!.tenantId : null };
}

/** One tenant's accounts in id order, or undefined when the tenant does not exist. */
export async function tenantAccounts(
  tx: Tx,
  tenantId: string,
  query: PlatformChannelHealthTenantQuery,
  asOf: Date,
) {
  const [tenant] = await tx
    .select({ id: tenants.id, name: tenants.name, slug: tenants.slug, status: tenants.status })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (tenant === undefined) return undefined;
  const rows = await tx
    .select({
      channelAccountId: h.channelAccountId,
      kind: h.kind,
      sessionState: h.sessionState,
      statusReason: h.statusReason,
      closeCode: h.closeCode,
      statusChangedAt: h.statusChangedAt,
      lastEventAt: h.lastEventAt,
      lastProbeAt: h.lastProbeAt,
      drops24h: sql<number>`${drops(asOf)}::int`.mapWith(Number),
    })
    .from(h)
    .where(
      and(
        eq(h.accountTenantId, tenantId),
        query.cursor === undefined ? undefined : gt(h.channelAccountId, query.cursor),
      ),
    )
    .orderBy(asc(h.channelAccountId))
    .limit(query.limit + 1);
  const items: PlatformChannelHealthAccount[] = rows.slice(0, query.limit).map((r) => ({
    channelAccountId: r.channelAccountId,
    kind: r.kind,
    sessionState: r.sessionState,
    statusReason: r.statusReason,
    closeCode: r.closeCode,
    statusChangedAt: r.statusChangedAt.toISOString(),
    lastEventAt: iso(r.lastEventAt),
    lastProbeAt: iso(r.lastProbeAt),
    unconfirmed: isProbeUnconfirmed(r, asOf),
    drops24h: r.drops24h,
  }));
  return {
    tenant,
    items,
    nextCursor: rows.length > query.limit ? items.at(-1)!.channelAccountId : null,
  };
}
