// S7-06c; CLAUDE.md invariants 1, 6, 8. Continuous (event/drip/reactivation) draft writes. Called
// by the service only after the closed rollout gate, inside its withTenant transaction (RLS): the
// draft row, its history and the audit row commit or roll back together. No enrollment, recipient,
// message or job is created here; no trigger/steps content reaches the audit.
import type { CampaignContinuousKind, CampaignStep, CampaignTrigger } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import type { AuditContext } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import {
  CAMPAIGN_PROJECTION,
  type CampaignRow,
  campaignRowOf,
  insertCampaignAccounts,
} from './campaign.repository.js';

/** The editable configuration of a continuous campaign, already validated by the service. */
export interface ContinuousDraftConfig {
  name: string;
  segmentId: string | null;
  trigger: CampaignTrigger;
  steps: CampaignStep[];
  endsAt: string;
}
type ChangeKey = 'name' | 'audience' | 'trigger' | 'steps' | 'endsAt';
export type ContinuousChanges = Partial<Record<ChangeKey, 'changed'>>;

const auditContext = (context: AuditContext | undefined) =>
  context === undefined ? {} : { context };
/** JSON with sorted object keys: stored jsonb and parsed input compare by value, not key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
const idOf = (id: string | null | undefined) => id?.toLowerCase() ?? null;
const instant = (t: string | null | undefined) =>
  t === null || t === undefined ? null : Date.parse(t);

/** Change markers (field codes only) between the stored row and the next configuration. */
export function continuousChanges(
  row: CampaignRow,
  next: ContinuousDraftConfig,
): ContinuousChanges {
  const after: ContinuousChanges = {};
  if (next.name !== row.name) after.name = 'changed';
  if (idOf(row.segmentId) !== idOf(next.segmentId)) after.audience = 'changed';
  if (canonical(next.trigger) !== canonical(row.trigger ?? null)) after.trigger = 'changed';
  if (canonical(next.steps) !== canonical(row.steps ?? null)) after.steps = 'changed';
  if (instant(next.endsAt) !== instant(row.endsAt)) after.endsAt = 'changed';
  return after;
}

/** SET items of the editable configuration; branch, account, kind and status are never written. */
const configSet = (next: ContinuousDraftConfig): SQL[] => [
  sql`name = ${next.name}`,
  sql`segment_id = ${next.segmentId}::uuid`,
  sql`trigger = ${JSON.stringify(next.trigger)}::jsonb`,
  sql`steps = ${JSON.stringify(next.steps)}::jsonb`,
  sql`ends_at = ${next.endsAt}::timestamptz`,
];

export async function insertContinuousDraft(
  tx: Tx,
  audit: AuditWriter,
  input: ContinuousDraftConfig & {
    actorUserId: string;
    branchId: string;
    /** S15-08b: the selected account set, primary first (checked by the caller). */
    channelAccountIds: readonly string[];
    kind: CampaignContinuousKind;
    context?: AuditContext | undefined;
  },
): Promise<CampaignRow> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind,
      name, status, segment_id, template, trigger, steps, starts_at, ends_at, created_by)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${input.branchId}::uuid,
      ${input.channelAccountIds[0]!}::uuid, ${input.kind}, ${input.name}, 'draft',
      ${input.segmentId}::uuid, NULL, ${JSON.stringify(input.trigger)}::jsonb,
      ${JSON.stringify(input.steps)}::jsonb, NULL, ${input.endsAt}::timestamptz,
      ${input.actorUserId}::uuid)`);
  await insertCampaignAccounts(tx, id, input.channelAccountIds);
  await tx.execute(sql`INSERT INTO campaign_status_history (id, tenant_id, campaign_id, from_status,
      to_status, actor_user_id, reason_code)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid, NULL, 'draft',
      ${input.actorUserId}::uuid, NULL)`);
  await audit.record(tx, {
    action: 'campaign.created',
    actor: { kind: 'user', id: input.actorUserId },
    objectId: id,
    after: { kind: input.kind, branchIds: [input.branchId] },
    ...auditContext(input.context),
  });
  // Read after the set rows: a RETURNING subquery does not see the trigger-linked primary.
  return (await campaignRowOf(
    tx,
    sql`SELECT ${CAMPAIGN_PROJECTION} FROM campaigns WHERE campaigns.id = ${id}::uuid`,
  ))!;
}

/**
 * Draft or rejected edit: status unchanged, CAS on version. Returns the row untouched for a no-op
 * and undefined when the version (or status) moved; writes the config_changed audit otherwise.
 */
export async function updateContinuousDraft(
  tx: Tx,
  audit: AuditWriter,
  input: {
    row: CampaignRow;
    version: number;
    next: ContinuousDraftConfig;
    actorUserId: string;
    context?: AuditContext | undefined;
  },
): Promise<CampaignRow | undefined> {
  const { row, version, next } = input;
  const after = continuousChanges(row, next);
  if (Object.keys(after).length === 0) return row;
  const saved = await campaignRowOf(
    tx,
    sql`UPDATE campaigns SET ${sql.join(configSet(next), sql`, `)}, version = version + 1,
        updated_at = clock_timestamp()
      WHERE id = ${row.id}::uuid AND version = ${version} AND kind <> 'broadcast'
        AND status IN ('draft', 'rejected')
      RETURNING ${CAMPAIGN_PROJECTION}`,
  );
  if (saved === undefined) return undefined;
  await audit.record(tx, {
    action: 'campaign.config_changed',
    actor: { kind: 'user', id: input.actorUserId },
    objectId: row.id,
    after,
    ...auditContext(input.context),
  });
  return saved;
}

/** True when every id is a distinct active service enabled at exactly this branch (RLS tenant). */
export async function servicesEnabledAtBranch(
  tx: Tx,
  branchId: string,
  serviceIds: readonly string[],
): Promise<boolean> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(DISTINCT s.id)::int AS n
    FROM unnest(${sql.param([...serviceIds])}::uuid[]) AS i(id)
    JOIN branch_services bs ON bs.tenant_id = current_setting('app.tenant_id')::uuid
      AND bs.service_id = i.id AND bs.branch_id = ${branchId}::uuid AND bs.enabled
    JOIN services s ON s.tenant_id = bs.tenant_id AND s.id = bs.service_id
      AND s.status = 'active'`);
  return (rows[0]?.n ?? 0) === serviceIds.length;
}
