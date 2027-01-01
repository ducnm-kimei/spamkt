// S3-11d; US-CUS-06; erd.md decisions 29, 32 and merge section;
// brainstorm §4.8-4.10; CLAUDE.md invariants 1, 4, 5, 8.
// Runs inside the caller's withTenant; caller loads permissions and holds both customer locks.
import { syncCustomerNickname } from './customer-nickname.js';
import type { Scope } from '@spamkt/shared';
import { and, inArray, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { customers } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { mergeAssignees } from '../chat/assignees/assignee-writes.js';
import { revokeSessions } from '../portal/auth/customer-session.repository.js';
import { scopePredicate } from '../rbac/scope-sql.js';
import { CUSTOMER_RESOURCE, type CustomerAccess, customerScopeWhere } from './customer-scope.js';

// Every table with a customer_id column or a foreign key to customers must be listed
// (test/customer/customer-merge-coverage.test.ts); lineage tables keep the original customer_id
// and are read through customerLineage.
export const CUSTOMER_LINKS = {
  customer_identities: 'move',
  customer_global_ids: 'move', // S15-14a / ADR 0003 M13: the globalId follows the kept profile
  channel_contacts: 'move', // S15-15a: the friend row follows the kept profile
  customer_accounts: 'move', // S11-02a: the customer app login follows the kept profile
  conversations: 'move',
  customer_assignees: 'union',
  customer_tags: 'union',
  customer_phone_claims: 'union',
  customer_notes: 'lineage',
  customer_verification_codes: 'lineage', // S11-02b: immutable proof bindings keep the original customer
  customer_assignee_events: 'lineage',
  consents: 'lineage',
  opt_outs: 'lineage',
  opt_out_events: 'lineage',
  customer_clinical_profiles: 'lineage',
  customer_clinical_notes: 'lineage',
  customer_clinical_photos: 'lineage',
  customer_clinical_session_metrics: 'lineage', // S13-03a: rows keep their customer, read through the lineage
  customer_clinical_visibility: 'lineage', // S13-03a
  appointments: 'lineage', // S4-03: customer_id is immutable (trigger), read through customerLineage
  booking_links: 'lineage', // S4-04
  appointment_holds: 'lineage', // S12-01a: portal hold keeps original customer_id (temporary row), read through customerLineage
  campaign_recipients: 'lineage', // S6-04: rows keep their profile; feed and send read the lineage
  customer_import_rows: 'lineage', // match import: the result keeps its profile; lists follow merged_into_id
  calls: 'lineage', // S36-01a: a call keeps the profile it was made with
  // S7-03a, ERD 42/43/52: merge preserves original profiles without moving/stopping enrollments.
  // The later S7 feeder checks the whole merge chain and stops duplicate enrollments with merged.
  campaign_enrollments: 'lineage',
  // S15-09a / ADR 0003 M16: conflict rows keep their original customer ids.
  customer_identity_conflicts: 'lineage',
  // S19-01a: orders and the payment ledger keep the profile they were recorded on.
  customer_orders: 'lineage',
  customer_payments: 'lineage',
  // S13-01a: a package and its usage ledger keep the profile it was sold to.
  customer_packages: 'lineage',
  customer_merges: 'history',
  customers: 'self',
} as const satisfies Record<string, 'move' | 'union' | 'lineage' | 'history' | 'self'>;

type Links = Readonly<Record<string, (typeof CUSTOMER_LINKS)[keyof typeof CUSTOMER_LINKS]>>;
export function uncoveredTables(catalog: readonly string[], links: Links = CUSTOMER_LINKS) {
  const tables = new Set(catalog);
  return {
    missing: [...tables].filter((table) => !Object.hasOwn(links, table)).sort(),
    stale: Object.keys(links)
      .filter((table) => !tables.has(table))
      .sort(),
  };
}

export const HANDLED = [
  'customer_identities',
  'customer_global_ids',
  'channel_contacts',
  'customer_accounts',
  'conversations',
  'customer_assignees',
  'customer_tags',
  'customer_phone_claims',
] as const;
// S15-14b (ADR 0003 M18): what a clean provisional profile may hold; every other move, union or
// lineage row of CUSTOMER_LINKS blocks the automatic merge (customer-global-id.ts).
export const CLEAN_EXEMPT = [
  'customer_identities',
  'conversations',
  'customer_global_ids',
  'customers',
] as const;
const writableLinks = Object.fromEntries(
  Object.entries(CUSTOMER_LINKS).filter(([, mode]) => mode === 'move' || mode === 'union'),
);
const coverage = uncoveredTables(HANDLED, writableLinks);
if (coverage.missing.length || coverage.stale.length) {
  throw new Error('Customer merge steps do not cover the linked-table registry');
}

export const customerLineage = (keptId: SQL) => sql`ARRAY(SELECT ${keptId} UNION ALL
  SELECT c.id FROM customers c WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
    AND c.merged_into_id = ${keptId})`;

const uuid = z.uuid();
export async function lockMergePair(
  tx: Tx,
  access: CustomerAccess,
  edit: Scope,
  keptId: string,
  mergedId: string,
) {
  if (!uuid.safeParse(keptId).success || !uuid.safeParse(mergedId).success) return [];
  return tx
    .select({
      id: customers.id,
      version: customers.version,
      mergedIntoId: customers.mergedIntoId,
    })
    .from(customers)
    .where(
      and(
        inArray(customers.id, [keptId, mergedId]),
        customerScopeWhere(access),
        scopePredicate(CUSTOMER_RESOURCE, { userId: access.userId, scope: edit }),
      ),
    )
    .orderBy(customers.id)
    .for('update');
}

export async function hasPhoneClaimBetween(tx: Tx, a: string, b: string): Promise<boolean> {
  const { rows } = await tx.execute<{ found: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM customer_phone_claims p JOIN customer_identities i
      ON i.tenant_id = p.tenant_id AND i.kind = 'phone' AND i.value_bidx = p.value_bidx
    WHERE (p.customer_id = ${a} AND i.customer_id = ${b})
       OR (p.customer_id = ${b} AND i.customer_id = ${a})) AS found`);
  return rows[0]!.found;
}

/** ADR 0003 M6: the branches either profile of the pair belongs to: appointments (any status) on
 * either lineage, and the branch lists of the accounts of either profile's 1-1 conversations. */
export async function mergeBranchIds(tx: Tx, a: string, b: string): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT DISTINCT ap.branch_id::text AS id FROM appointments ap
      WHERE ap.tenant_id = current_setting('app.tenant_id')::uuid
        AND (ap.customer_id = ANY (${customerLineage(sql`${a}::uuid`)})
          OR ap.customer_id = ANY (${customerLineage(sql`${b}::uuid`)}))
    UNION
    SELECT cab.branch_id::text AS id FROM conversations cv
      JOIN channel_account_branches cab
        ON cab.tenant_id = cv.tenant_id AND cab.channel_account_id = cv.channel_account_id
      WHERE cv.tenant_id = current_setting('app.tenant_id')::uuid
        AND cv.customer_id IN (${a}::uuid, ${b}::uuid) AND cv.thread_type = 'user'`);
  return rows.map((row) => row.id.toLowerCase());
}

/** Who merged: a staff user (S3-11e) or the system resolving a Zalo globalId (S15-14b, M18). */
export type MergeActor = { kind: 'user'; userId: string } | { kind: 'system' };

export async function applyMerge(
  tx: Tx,
  input: { keptId: string; mergedId: string; actor: MergeActor },
) {
  const { keptId, mergedId, actor } = input;
  // customers (self): mark the source before any move, then flatten its children.
  await tx.execute(sql`UPDATE customers SET merged_into_id = ${keptId}, merged_at = now(),
    version = version + 1, updated_at = now() WHERE id = ${mergedId}`);
  const children = await tx.execute(sql`UPDATE customers SET merged_into_id = ${keptId},
    updated_at = now() WHERE merged_into_id = ${mergedId}`);
  // customer_identities (move).
  const identities = await tx.execute(sql`UPDATE customer_identities SET customer_id = ${keptId},
    updated_at = now() WHERE customer_id = ${mergedId}`);
  // customer_global_ids (move): (tenant_id, global_id) stays unique, only the owner changes.
  const globalIds = await tx.execute(sql`UPDATE customer_global_ids SET customer_id = ${keptId},
    updated_at = now() WHERE customer_id = ${mergedId}`);
  // channel_contacts (move): preserve the account-scoped friend row and exclusion choice.
  await tx.execute(sql`UPDATE channel_contacts SET customer_id = ${keptId},
    updated_at = now() WHERE customer_id = ${mergedId}`);
  // A non-friend's alias reaches a customer only through the UID just moved.
  await syncCustomerNickname(tx, keptId);
  // The merged profile's app sessions end here: a session must not outlive its profile (the guard
  // also refuses it through merged_into_id). Not part of `moved`: its shape is fixed.
  const revokedSessions = await revokeSessions(tx, {
    where: { customerId: mergedId },
    reason: 'merged',
    actor: actor.kind === 'user' ? { kind: 'user', id: actor.userId } : { kind: 'system' },
  });
  // customer_accounts (move): the app login and its credentials follow the kept profile.
  await tx.execute(sql`UPDATE customer_accounts SET customer_id = ${keptId},
    updated_at = now() WHERE customer_id = ${mergedId}`);
  // conversations (move): customer locks precede conversation locks.
  const conversations = await tx.execute(sql`UPDATE conversations SET customer_id = ${keptId},
    updated_at = now() WHERE customer_id = ${mergedId}`);
  // customer_assignees (union): sole writer preserves kept kinds.
  const assignees = await mergeAssignees(tx, keptId, mergedId);
  // customer_tags (union): count newly attached tags, as for assignees.
  const tags = await tx.execute(sql`INSERT INTO customer_tags
    (tenant_id, customer_id, tag_id, created_by, created_at)
    SELECT tenant_id, ${keptId}, tag_id, created_by, created_at FROM customer_tags
      WHERE customer_id = ${mergedId} ON CONFLICT DO NOTHING`);
  await tx.execute(sql`DELETE FROM customer_tags WHERE customer_id = ${mergedId}`);
  // customer_phone_claims (union): source evidence is append-only.
  await tx.execute(sql`INSERT INTO customer_phone_claims
    (tenant_id, customer_id, value_bidx, created_by)
    SELECT tenant_id, ${keptId}, value_bidx, created_by FROM customer_phone_claims
      WHERE customer_id = ${mergedId} ON CONFLICT DO NOTHING`);
  const moved = {
    identities: identities.rowCount ?? 0,
    global_ids: globalIds.rowCount ?? 0,
    conversations: conversations.rowCount ?? 0,
    assignees: assignees.added.length,
    tags: tags.rowCount ?? 0,
    merged_children: children.rowCount ?? 0,
  };
  const mergeId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_merges
    (id, tenant_id, kept_customer_id, merged_customer_id, actor_kind, actor_user_id, moved)
    VALUES (${mergeId}, current_setting('app.tenant_id')::uuid, ${keptId}, ${mergedId},
      ${actor.kind}, ${actor.kind === 'user' ? actor.userId : null}::uuid,
      ${JSON.stringify(moved)}::jsonb)`);
  return { mergeId, moved, revokedSessions };
}
