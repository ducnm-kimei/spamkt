// S3-12c; brainstorm §3.1-3.4; permissions.md §2, §5; erd.md decisions 29, 30, §9, §13; Q-28
// (1a)+(3a); CLAUDE.md invariants 1, 2, 7. The sole access check of every clinical route, run
// inside the caller's withTenant (spa_app, RLS) with permissions read in that transaction.
// Order: 403 (customer.view, then the clinical permission) -> 404 (malformed id, another
// tenant's, merged, outside customer.view ∩ the clinical scope: one body) -> 409 (requireConsent).
// The effective consent is the latest clinical_data row on the kept customer's merge lineage
// (created_at DESC, id DESC), the same rule as the clinical_consent_guard trigger (0051).
import {
  CLINICAL_ERROR_CODES,
  CLINICAL_SESSION_STATUSES,
  type CONSENT_METHODS,
  type CONSENT_STATUSES,
  type EffectivePermissions,
  type Permission,
  scopeOf,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import {
  foundInScope,
  scopedNotFound,
  scopePredicate,
  verifiedScope,
} from '../../rbac/scope-sql.js';
import { customerLineage } from '../customer-merge.repository.js';
import {
  CUSTOMER_RESOURCE,
  customerAccessOf,
  customerScopeWhere,
  notMerged,
} from '../customer-scope.js';
import { branchCoveredForCreate } from '../customer-write.repository.js';

/** What a route needs: the consent status (customer.view only) or the clinical data itself. */
export type ClinicalNeed = 'consent.view' | 'clinical.view' | 'clinical.note';
const CLINICAL_PERMISSION: Readonly<Record<Exclude<ClinicalNeed, 'consent.view'>, Permission>> = {
  'clinical.view': 'customer.clinical.view',
  'clinical.note': 'customer.clinical.note',
};
const uuid = z.uuid();

/**
 * The kept customer `id` (lowercase) the caller may reach for `need`, optionally locking its
 * customers row (`share`: a clinical write waits for a consent change; `update`: a consent change
 * or a photo slot). 403 PERMISSION_DENIED without customer.view or the clinical permission; the
 * scoped 404 for anything else it cannot reach.
 */
export async function clinicalCustomer(
  tx: Tx,
  effective: EffectivePermissions,
  userId: string,
  id: string,
  need: ClinicalNeed,
  lock?: 'share' | 'update',
): Promise<string> {
  const access = customerAccessOf(effective, userId); // 403 without customer.view
  const clinical =
    need === 'consent.view' ? undefined : scopeOf(effective, CLINICAL_PERMISSION[need]);
  if (need !== 'consent.view' && clinical === undefined)
    throw new AppException(403, PERMISSION_DENIED);
  if (!uuid.safeParse(id).success) throw scopedNotFound();
  const intersect =
    clinical === undefined
      ? sql`true`
      : scopePredicate(CUSTOMER_RESOURCE, { userId, scope: verifiedScope(clinical) });
  const locking = lock === 'update' ? sql` FOR UPDATE` : lock === 'share' ? sql` FOR SHARE` : sql``;
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT customers.id AS "id" FROM customers
    WHERE customers.id = ${id}::uuid AND ${notMerged} AND ${customerScopeWhere(access)}
      AND ${intersect}${locking}`);
  return foundInScope(rows).id.toLowerCase();
}

export type EffectiveConsent = {
  id: string;
  status: (typeof CONSENT_STATUSES)[number];
  textVersion: string;
  method: (typeof CONSENT_METHODS)[number];
  branchId: string;
  recordedBy: string;
  /** ISO 8601 UTC, millisecond precision. */
  recordedAt: string;
};

/** The latest clinical_data consent on `keptId`'s merge lineage, if any (granted or withdrawn). */
export async function effectiveConsent(
  tx: Tx,
  keptId: string,
): Promise<EffectiveConsent | undefined> {
  const { rows } = await tx.execute<EffectiveConsent>(sql`SELECT k.id AS "id", k.status AS "status",
      k.text_version AS "textVersion", k.method AS "method", k.branch_id AS "branchId",
      k.recorded_by AS "recordedBy",
      to_char(k.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "recordedAt"
    FROM consents k
    WHERE k.kind = 'clinical_data' AND k.customer_id = ANY(${customerLineage(sql`${keptId}::uuid`)})
    ORDER BY k.created_at DESC, k.id DESC LIMIT 1`);
  return rows[0];
}

/** The effective consent when granted; otherwise 409 CONSENT_REQUIRED (none, or withdrawn). */
export async function requireConsent(tx: Tx, keptId: string): Promise<EffectiveConsent> {
  const found = await effectiveConsent(tx, keptId);
  if (found?.status !== 'granted')
    throw new AppException(409, CLINICAL_ERROR_CODES.CONSENT_REQUIRED);
  return found;
}

/**
 * Whether the caller may record a consent or a clinical note at `branchId`: an active branch its
 * customer.clinical.note scope covers (branchCoveredForCreate's rule). false without the
 * permission or for a malformed id.
 */
export async function clinicalBranchCovered(
  tx: Tx,
  userId: string,
  effective: EffectivePermissions,
  branchId: string,
): Promise<boolean> {
  const note = scopeOf(effective, 'customer.clinical.note');
  if (note === undefined || !uuid.safeParse(branchId).success) return false;
  return branchCoveredForCreate(tx, userId, verifiedScope(note), branchId);
}

/**
 * The session appointment `appointmentId` of the kept customer's merge lineage (S13-03b): any other
 * appointment (malformed id, unknown, another customer's or tenant's) is the scoped 404; a status
 * before check-in (or cancelled, rejected, no-show) is 409 SESSION_NOT_STARTED.
 */
export async function sessionAppointment(
  tx: Tx,
  keptId: string,
  appointmentId: string,
): Promise<string> {
  if (!uuid.safeParse(appointmentId).success) throw scopedNotFound();
  const { rows } = await tx.execute<{ id: string; status: string }>(sql`SELECT a.id::text AS "id",
      a.status AS "status" FROM appointments a
    WHERE a.id = ${appointmentId}::uuid
      AND a.customer_id = ANY(${customerLineage(sql`${keptId}::uuid`)})`);
  const found = foundInScope(rows);
  if (!(CLINICAL_SESSION_STATUSES as readonly string[]).includes(found.status))
    throw new AppException(409, CLINICAL_ERROR_CODES.SESSION_NOT_STARTED);
  return found.id;
}
