// S6-08a/b/d; migration campaigns grants. All calls run in the service's withTenant transaction (RLS).
import type {
  CampaignAudienceOptions,
  CampaignDto,
  CampaignSettings,
  SegmentFilter,
} from '@spamkt/shared';
import { eq, type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { tenants } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { isUuid } from '../booking/booking-access.js';
import { encodeInboxCursor } from '../chat/inbox-cursor.js';
import { countCandidatesOn } from './campaign-eligibility.repository.js';
import type { StoredCampaignImage } from './campaign-image.js';
import { recipientUnknownSql } from './campaign-unknown.js';

export type CampaignRow = CampaignDto;
type Row = CampaignRow & { cursorAt: string } & Record<string, unknown>;
const iso = (col: SQL) => sql`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const c = (name: string) => sql.raw(`campaigns.${name}`);
/**
 * Per-status recipient counts of the campaign row in scope (`campaigns` alias). `OFFSET 0` keeps the
 * planner from flattening the inner select and repeating its message lookup at every use of `unk`.
 */
const RECIPIENT_COUNTS = sql`(SELECT jsonb_build_object('pending', count(*) FILTER (WHERE r.status = 'pending'),
      'queued', count(*) FILTER (WHERE r.status = 'queued'),
      'sent', count(*) FILTER (WHERE r.status = 'sent' AND NOT r.unk),
      'unknown', count(*) FILTER (WHERE r.unk),
      'failed', count(*) FILTER (WHERE r.status = 'failed'),
      'skipped', count(*) FILTER (WHERE r.status = 'skipped'))
    FROM (SELECT cr.status, ${recipientUnknownSql('cr')} AS unk
      FROM campaign_recipients cr WHERE cr.tenant_id = campaigns.tenant_id
        AND cr.campaign_id = campaigns.id OFFSET 0) r)`;
/** S15-08b: the campaign's account set, primary first (the primary alone when no row is visible). */
const ACCOUNT_SET = sql`COALESCE((SELECT array_agg(s.channel_account_id::text
        ORDER BY s.channel_account_id = campaigns.channel_account_id DESC, s.created_at,
          s.channel_account_id)
      FROM campaign_channel_accounts s WHERE s.tenant_id = campaigns.tenant_id
        AND s.campaign_id = campaigns.id), ARRAY[campaigns.channel_account_id::text])`;
export const CAMPAIGN_PROJECTION = sql`campaigns.id::text AS id, campaigns.branch_id::text AS "branchId",
  campaigns.channel_account_id::text AS "channelAccountId", ${ACCOUNT_SET} AS "channelAccountIds",
  campaigns.kind, campaigns.name,
  campaigns.status, campaigns.segment_id::text AS "segmentId", campaigns.template,
  jsonb_build_object('messageFirst', campaigns.message_first,
    'includeOpenConversations', campaigns.include_open_conversations,
    'includeRecentContacts', campaigns.include_recent_contacts,
    'lookupUnknown', campaigns.lookup_unknown) AS "audienceOptions",
  CASE WHEN campaigns.image_key IS NOT NULL THEN jsonb_build_object('mimeType', campaigns.image_mime,
    'sizeBytes', campaigns.image_size, 'width', campaigns.image_width,
    'height', campaigns.image_height) END AS image,
  EXISTS (SELECT 1 FROM customer_imports li WHERE li.tenant_id = campaigns.tenant_id
    AND li.segment_id = campaigns.segment_id
    AND li.lookup_status IN ('waiting', 'running')) AS "listGrowing",
  campaigns.trigger, campaigns.steps,
  campaigns.filter_snapshot AS "filterSnapshot", campaigns.filter_version::int AS "filterVersion",
  campaigns.rules_snapshot AS "rulesSnapshot", ${iso(c('starts_at'))} AS "startsAt",
  ${iso(c('ends_at'))} AS "endsAt", ${iso(c('segment_baseline_at'))} AS "segmentBaselineAt",
  ${iso(c('last_tick_at'))} AS "lastTickAt",
  campaigns.created_by::text AS "createdBy", campaigns.approved_by::text AS "approvedBy",
  ${iso(c('approved_at'))} AS "approvedAt", campaigns.rejection_reason AS "rejectionReason",
  campaigns.paused_by::text AS "pausedBy", campaigns.pause_reason AS "pauseReason",
  ${iso(c('paused_at'))} AS "pausedAt", campaigns.edited_since_approval AS "editedSinceApproval",
  ${iso(c('completed_at'))} AS "completedAt", ${iso(c('cancelled_at'))} AS "cancelledAt",
  campaigns.version, ${iso(c('created_at'))} AS "createdAt", ${iso(c('updated_at'))} AS "updatedAt",
  ${RECIPIENT_COUNTS} AS "recipientCounts",
  to_char(campaigns.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"`;
const strip = (row: Row): CampaignRow => {
  const rest: Partial<Row> = { ...row };
  delete rest.cursorAt;
  if (rest.kind === 'broadcast') {
    const optional = rest as Record<string, unknown>;
    delete optional['trigger'];
    delete optional['steps'];
    delete optional['endsAt'];
    delete optional['segmentBaselineAt'];
    delete optional['lastTickAt'];
  } else {
    delete (rest as Record<string, unknown>)['audienceOptions'];
    delete (rest as Record<string, unknown>)['image'];
    delete (rest as Record<string, unknown>)['listGrowing'];
  }
  return rest as CampaignRow;
};
const rowsOf = async (tx: Tx, query: SQL) => (await tx.execute<Row>(query)).rows;
/** First row of a query that selects or returns CAMPAIGN_PROJECTION, without its cursor column. */
export async function campaignRowOf(tx: Tx, query: SQL): Promise<CampaignRow | undefined> {
  const row = (await rowsOf(tx, query))[0];
  return row === undefined ? undefined : strip(row);
}

/** Re-reads recipientCounts after recipients changed in this transaction (RETURNING is stale). */
export async function withFreshCounts(tx: Tx, row: CampaignRow): Promise<CampaignRow> {
  const r = await tx.execute<{ recipientCounts: CampaignRow['recipientCounts'] }>(
    sql`SELECT ${RECIPIENT_COUNTS} AS "recipientCounts" FROM campaigns WHERE campaigns.id = ${row.id}::uuid`,
  );
  const counts = r.rows[0]?.recipientCounts;
  return counts === undefined ? row : { ...row, recipientCounts: counts };
}

export interface CampaignContent {
  name: string;
  segmentId: string;
  template: string;
  startsAt: string | null;
  audienceOptions: CampaignAudienceOptions;
  /** US-CMP-26: undefined = leave the stored image, null = remove it. */
  image?: StoredCampaignImage | null | undefined;
}
/** SET items for the editable content (S6-08b); identity columns are never written. */
export const contentSet = (b: CampaignContent): SQL[] => [
  sql`name = ${b.name}`,
  sql`segment_id = ${b.segmentId}::uuid`,
  sql`template = ${b.template}`,
  sql`starts_at = ${b.startsAt}::timestamptz`,
  sql`message_first = ${b.audienceOptions.messageFirst}`,
  sql`include_open_conversations = ${b.audienceOptions.includeOpenConversations}`,
  sql`include_recent_contacts = ${b.audienceOptions.includeRecentContacts}`,
  sql`lookup_unknown = ${b.audienceOptions.lookupUnknown}`,
  ...(b.image === undefined
    ? []
    : [
        sql`image_key = ${b.image?.storageKey ?? null}, image_mime = ${b.image?.mimeType ?? null},
          image_size = ${b.image?.sizeBytes ?? null}::int, image_width = ${b.image?.width ?? null}::int,
          image_height = ${b.image?.height ?? null}::int`,
      ]),
];

/** The stored object of a campaign's image (never part of a DTO); null = text only. */
export async function campaignImageOf(
  tx: Tx,
  id: string,
): Promise<{ storageKey: string; mimeType: string } | null> {
  const { rows } = await tx.execute<{ storageKey: string; mimeType: string }>(
    sql`SELECT image_key AS "storageKey", image_mime AS "mimeType" FROM campaigns
      WHERE id = ${id}::uuid AND image_key IS NOT NULL`,
  );
  return rows[0] ?? null;
}

/** Draft or rejected edit: status unchanged, CAS on version; undefined when the version moved. */
export const updateCampaignContent = (tx: Tx, id: string, version: number, b: CampaignContent) =>
  campaignRowOf(
    tx,
    sql`UPDATE campaigns SET ${sql.join(contentSet(b), sql`, `)}, version = version + 1,
        updated_at = clock_timestamp()
      WHERE id = ${id}::uuid AND version = ${version} RETURNING ${CAMPAIGN_PROJECTION}`,
  );

export async function findCampaign(
  tx: Tx,
  where: SQL,
  id: string,
  lock: boolean,
): Promise<CampaignRow | undefined> {
  if (!isUuid(id)) return undefined;
  return campaignRowOf(
    tx,
    sql`SELECT ${CAMPAIGN_PROJECTION} FROM campaigns WHERE ${where} AND campaigns.id = ${id}::uuid
      ${lock ? sql`FOR UPDATE` : sql``}`,
  );
}

export async function listCampaigns(
  tx: Tx,
  where: SQL,
  f: { status?: string | undefined; branchId?: string | undefined },
  limit: number,
  after: { at: string; id: string } | undefined,
) {
  const status = f.status === undefined ? sql`` : sql`AND campaigns.status = ${f.status}`;
  const branch =
    f.branchId === undefined ? sql`` : sql`AND campaigns.branch_id = ${f.branchId}::uuid`;
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (campaigns.created_at, campaigns.id) < (${after.at}::timestamptz, ${after.id}::uuid)`;
  const page = await rowsOf(
    tx,
    sql`SELECT ${CAMPAIGN_PROJECTION} FROM campaigns WHERE ${where} ${status} ${branch} ${cursor}
      ORDER BY campaigns.created_at DESC, campaigns.id DESC LIMIT ${limit + 1}`,
  );
  const head = page.slice(0, limit);
  const last = head.at(-1);
  return {
    items: head.map(strip),
    nextCursor:
      page.length > limit && last !== undefined ? encodeInboxCursor(last.cursorAt, last.id) : null,
  };
}

/**
 * S15-08b: the rest of a new campaign's account set, in the creating transaction (the AFTER INSERT
 * trigger of migration 0097 already linked the primary). The caller checked selectableAccounts.
 */
export async function insertCampaignAccounts(
  tx: Tx,
  campaignId: string,
  ids: readonly string[],
): Promise<void> {
  await tx.execute(sql`INSERT INTO campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)
    SELECT current_setting('app.tenant_id')::uuid, ${campaignId}::uuid, x
    FROM unnest(${sql.param([...ids])}::uuid[]) AS x
    ON CONFLICT DO NOTHING`);
}

/** Re-reads a campaign written in this transaction (a RETURNING subquery misses trigger rows). */
const reread = async (tx: Tx, id: string): Promise<CampaignRow> =>
  (await campaignRowOf(
    tx,
    sql`SELECT ${CAMPAIGN_PROJECTION} FROM campaigns
    WHERE campaigns.id = ${id}::uuid`,
  ))!;

/** Broadcast draft on the account set `channelAccountIds` (primary = first). */
export async function insertCampaign(
  tx: Tx,
  userId: string,
  b: {
    name: string;
    branchId: string;
    channelAccountIds: readonly string[];
    segmentId: string;
    template: string;
    startsAt: string | null;
    audienceOptions: CampaignAudienceOptions;
    image: StoredCampaignImage | null;
  },
): Promise<CampaignRow> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind,
      name, status, segment_id, template, starts_at, created_by, message_first,
      include_open_conversations, include_recent_contacts, lookup_unknown, image_key, image_mime,
      image_size, image_width, image_height)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${b.branchId}::uuid,
      ${b.channelAccountIds[0]!}::uuid, 'broadcast', ${b.name}, 'draft', ${b.segmentId}::uuid,
      ${b.template}, ${b.startsAt}::timestamptz, ${userId}::uuid, ${b.audienceOptions.messageFirst},
      ${b.audienceOptions.includeOpenConversations}, ${b.audienceOptions.includeRecentContacts},
      ${b.audienceOptions.lookupUnknown}, ${b.image?.storageKey ?? null},
      ${b.image?.mimeType ?? null}, ${b.image?.sizeBytes ?? null}::int,
      ${b.image?.width ?? null}::int, ${b.image?.height ?? null}::int)`);
  await insertCampaignAccounts(tx, id, b.channelAccountIds);
  await tx.execute(sql`INSERT INTO campaign_status_history (id, tenant_id, campaign_id, from_status,
      to_status, actor_user_id, reason_code)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid, NULL, 'draft',
      ${userId}::uuid, NULL)`);
  return reread(tx, id);
}

/**
 * S15-08b: every account of the campaign's set is `active` and linked (channel_account_branches)
 * to at least one `active` branch. Replaces the single-account branch_id equality check, which
 * rejected campaigns created on an account that another branch owns and shares (ADR 0003 M11).
 */
export async function campaignAccountsUsable(tx: Tx, campaignId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ ok: boolean }>(sql`SELECT
      count(*) > 0 AND bool_and(a.lifecycle = 'active' AND EXISTS (
        SELECT 1 FROM channel_account_branches cab
        JOIN branches br ON br.tenant_id = cab.tenant_id AND br.id = cab.branch_id
          AND br.status = 'active'
        WHERE cab.tenant_id = a.tenant_id AND cab.channel_account_id = a.id)) AS ok
    FROM campaigns c
    JOIN campaign_channel_accounts s ON s.tenant_id = c.tenant_id AND s.campaign_id = c.id
    JOIN channel_accounts a ON a.tenant_id = s.tenant_id AND a.id = s.channel_account_id
    WHERE c.id = ${campaignId}::uuid`);
  return rows[0]?.ok === true;
}

export async function segmentForCampaign(
  tx: Tx,
  segWhere: SQL,
  segmentId: string,
  branchId: string,
): Promise<{ id: string; filterVersion: number; filter: unknown } | undefined> {
  const { rows } = await tx.execute<{ id: string; filterVersion: number; filter: unknown }>(
    sql`SELECT segments.id::text AS id, segments.filter_version::int AS "filterVersion", segments.filter
      FROM segments WHERE ${segWhere} AND segments.id = ${segmentId}::uuid
        AND segments.status = 'active'
        AND (segments.branch_id IS NULL OR segments.branch_id = ${branchId}::uuid)`,
  );
  return rows[0];
}

/**
 * S15-08c (ADR 0003 M11, A13): customers matching the filter with a 1-1 thread on any account of
 * the set (with `options` also those known there by Zalo uid, or by phone), each counted once, within `audience` (campaignAudienceWhere / creatorAudienceWhere).
 */
export const countRecipientCandidates = (
  tx: Tx,
  filter: SegmentFilter,
  accountIds: readonly string[],
  audience: SQL,
  options?: CampaignAudienceOptions,
): Promise<number> => countCandidatesOn(tx, filter, accountIds, audience, options);

/** S6-08d: called only with the tenant row locked (lockTenantProfile); other settings keys survive. */
export async function saveCampaignSettings(
  tx: Tx,
  tenantId: string,
  settings: Record<string, unknown>,
  campaign: CampaignSettings,
): Promise<void> {
  await tx
    .update(tenants)
    .set({ settings: { ...settings, campaign } })
    .where(eq(tenants.id, tenantId));
}
