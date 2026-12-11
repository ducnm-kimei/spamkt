// S7-06c; CLAUDE.md invariants 1, 2, 6, 8. Continuous campaign drafts (event, drip, reactivation):
// the caller's current permission and plan are checked by the service's run(); here scope and
// resource visibility come first, then the complete configuration, then the code-owned rollout
// gate. A valid but unsupported configuration answers 422 CAMPAIGN_KIND_UNAVAILABLE before any
// write. No one-shot audience cap (5000) and no per-branch active limit apply to a draft.
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as config from './campaign-config.repository.js';
import { keyCovers, segmentScopeWhere, selectableAccounts } from './campaign-scope.js';
import { applyCampaignTransition } from './campaign-transition.repository.js';
import * as repo from './campaign.repository.js';
import { branchActive } from './segment.repository.js';

const C = shared.CAMPAIGN_ERROR_CODES;
const fail = (status: number, code: string) => new AppException(status, code);
const badRequest = () => fail(400, shared.API_ERROR_CODES.BAD_REQUEST);
const KINDS: readonly string[] = ['event', 'drip', 'reactivation'];
const isContinuousKind = (kind: string): kind is shared.CampaignContinuousKind =>
  KINDS.includes(kind);

/** Code-owned rollout gate (ENABLED_CONTINUOUS_TRIGGERS; no request/env override). */
export function requireContinuousAvailable(kind: string, trigger: unknown): void {
  if (!shared.isCampaignKindAvailable(kind, trigger)) throw fail(422, C.CAMPAIGN_KIND_UNAVAILABLE);
}

interface ContinuousInput {
  kind: shared.CampaignContinuousKind;
  branchId: string;
  /** S15-08b: the account set (create: the body's; edit: the stored, immutable set). */
  channelAccountIds: readonly string[];
  segmentId: string | null | undefined;
  trigger: unknown;
  steps: unknown;
  endsAt: unknown;
}

/**
 * Segment visibility (404), sending account (422), then trigger/steps/template/end date and the
 * trigger's services at this exact branch. The end date is checked against the server's now:
 * activation starts at approval, which rechecks it.
 */
async function validateContinuous(
  tx: Tx,
  p: shared.EffectivePermissions,
  userId: string,
  input: ContinuousInput,
): Promise<Omit<config.ContinuousDraftConfig, 'name'>> {
  if (input.segmentId !== null && input.segmentId !== undefined) {
    const segment = await repo.segmentForCampaign(
      tx,
      segmentScopeWhere(p, userId),
      input.segmentId,
      input.branchId,
    );
    if (segment === undefined) throw scopedNotFound();
  }
  // Create and edit alike: the caller's campaign.create scope must cover every account of the set.
  if (!(await selectableAccounts(tx, p, input.channelAccountIds)))
    throw fail(422, C.CAMPAIGN_CHANNEL_UNAVAILABLE);
  // A valid trigger paired with another kind is unavailable; malformed triggers keep their
  // semantic validation code below, independently of whether their producer has merged.
  const parsedTrigger = shared.campaignTriggerSchema.safeParse(input.trigger);
  if (
    parsedTrigger.success &&
    ((input.kind === 'reactivation') !== (parsedTrigger.data.type === 'reactivation') ||
      (input.kind === 'event' && parsedTrigger.data.type === 'segment_entry'))
  )
    requireContinuousAvailable(input.kind, parsedTrigger.data);
  const now = Date.now();
  const r = shared.validateCampaignContinuousConfig(
    {
      kind: input.kind,
      segmentId: input.segmentId,
      trigger: input.trigger,
      steps: input.steps,
      endsAt: input.endsAt,
    },
    { activationAt: now, startsAt: now },
  );
  if (!r.ok) throw r.code === 'BAD_REQUEST' ? badRequest() : fail(422, r.code);
  const { trigger, steps, endsAt } = r.config;
  if (
    trigger.type === 'appointment_completed' &&
    trigger.serviceIds !== null &&
    !(await config.servicesEnabledAtBranch(tx, input.branchId, trigger.serviceIds))
  )
    throw fail(422, C.TRIGGER_INVALID);
  return { segmentId: r.config.segmentId ?? null, trigger, steps, endsAt };
}

/** POST /campaigns with a non-broadcast kind. */
export async function createContinuousDraft(
  tx: Tx,
  audit: AuditWriter,
  p: shared.EffectivePermissions,
  userId: string,
  raw: unknown,
  context: AuditContext | undefined,
): Promise<repo.CampaignRow> {
  const parsed = shared.campaignContinuousCreateEnvelopeSchema.safeParse(raw);
  if (!keyCovers(p, 'campaign.create', parsed.success ? parsed.data.branchId : null)) {
    // A malformed body only becomes a 400 once the caller could have reached some scope.
    if (!parsed.success && shared.scopeOf(p, 'campaign.create') !== undefined) throw badRequest();
    throw scopedNotFound();
  }
  if (!parsed.success) throw badRequest();
  const b = parsed.data;
  if (!(await branchActive(tx, b.branchId))) throw scopedNotFound();
  const kind = b.kind;
  if (!isContinuousKind(kind)) throw fail(422, C.CAMPAIGN_KIND_UNAVAILABLE);
  const channelAccountIds = shared.campaignAccountIdsOf(b);
  const valid = await validateContinuous(tx, p, userId, {
    kind,
    branchId: b.branchId,
    channelAccountIds,
    segmentId: b.segmentId,
    trigger: b.trigger,
    steps: b.steps,
    endsAt: b.endsAt,
  });
  requireContinuousAvailable(kind, valid.trigger);
  return config.insertContinuousDraft(tx, audit, {
    ...valid,
    name: b.name,
    kind,
    branchId: b.branchId,
    channelAccountIds,
    actorUserId: userId,
    context,
  });
}

/**
 * PATCH /campaigns/:id of a continuous row: the body is merged with the stored row, the merged
 * configuration is validated whole, a no-op returns the row, anything else meets the gate.
 */
export async function editContinuousDraft(
  tx: Tx,
  audit: AuditWriter,
  p: shared.EffectivePermissions,
  userId: string,
  row: repo.CampaignRow,
  raw: unknown,
  context: AuditContext | undefined,
): Promise<repo.CampaignRow> {
  if (row.kind === 'broadcast' || !keyCovers(p, 'campaign.create', row.branchId))
    throw scopedNotFound();
  const parsed = shared.campaignContinuousPatchEnvelopeSchema.safeParse(raw);
  if (!parsed.success) throw badRequest();
  const b = parsed.data;
  if (b.version !== row.version) throw fail(409, C.VERSION_CONFLICT);
  if (!shared.isEditableCampaignStatusOf(row.status, row.kind))
    throw fail(409, C.INVALID_TRANSITION);
  const valid = await validateContinuous(tx, p, userId, {
    kind: row.kind,
    branchId: row.branchId,
    channelAccountIds: row.channelAccountIds,
    segmentId: b.segmentId === undefined ? row.segmentId : b.segmentId,
    trigger: b.trigger === undefined ? row.trigger : b.trigger,
    steps: b.steps === undefined ? row.steps : b.steps,
    endsAt: b.endsAt === undefined ? row.endsAt : b.endsAt,
  });
  const next: config.ContinuousDraftConfig = { ...valid, name: b.name ?? row.name };
  if (Object.keys(config.continuousChanges(row, next)).length === 0) return row;
  requireContinuousAvailable(row.kind, next.trigger);
  // An approved campaign (running, paused, auto_paused) goes back to approval (S7-06d).
  if (row.status !== 'draft' && row.status !== 'rejected')
    return requestContinuousReapproval(tx, audit, {
      row,
      version: b.version,
      next,
      actorUserId: userId,
      context,
    });
  const saved = await config.updateContinuousDraft(tx, audit, {
    row,
    version: b.version,
    next,
    actorUserId: userId,
    context,
  });
  if (saved === undefined) throw fail(409, C.VERSION_CONFLICT);
  return saved;
}

/**
 * Edit of an approved continuous campaign (running, paused, auto_paused): any change of the
 * configuration needs a new approval, whoever edits and whatever the approval setting. The new
 * configuration is stored with status pending_approval and edited_since_approval in one CAS
 * transition; the approved filter/rules snapshots stay until the next approval, and nothing is sent
 * while pending. A no-op returns the row unchanged. The caller validated `next` and the gate.
 */
export async function requestContinuousReapproval(
  tx: Tx,
  audit: AuditWriter,
  input: {
    row: repo.CampaignRow;
    version: number;
    next: config.ContinuousDraftConfig;
    actorUserId: string;
    context?: AuditContext | undefined;
  },
): Promise<repo.CampaignRow> {
  const { row, next } = input;
  if (row.version !== input.version) throw fail(409, C.VERSION_CONFLICT);
  const after = config.continuousChanges(row, next);
  if (Object.keys(after).length === 0) return row;
  const check = shared.checkCampaignTransition({
    from: row.status,
    to: 'pending_approval',
    kind: row.kind,
    roles: ['create'],
    isCreator: false,
    isPausedBy: false,
    editedSinceApproval: row.editedSinceApproval,
  });
  if (row.kind === 'broadcast' || row.status === 'draft' || row.status === 'rejected' || !check.ok)
    throw fail(409, C.INVALID_TRANSITION);
  return applyCampaignTransition(tx, audit, {
    row,
    to: 'pending_approval',
    version: input.version,
    actorUserId: input.actorUserId,
    reasonCode: 'edited',
    set: [
      sql`name = ${next.name}`,
      sql`segment_id = ${next.segmentId}::uuid`,
      sql`trigger = ${JSON.stringify(next.trigger)}::jsonb`,
      sql`steps = ${JSON.stringify(next.steps)}::jsonb`,
      sql`ends_at = ${next.endsAt}::timestamptz`,
      sql`edited_since_approval = true, pause_reason = NULL, paused_at = NULL, paused_by = NULL`,
    ],
    audit: { action: 'campaign.config_changed', after },
    context: input.context,
  });
}
