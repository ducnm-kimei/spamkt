// S3-20b: the expected customer and skin/health access of a fixture user, written from the
// documents only: docs/plan/permissions.md §1 (scopes), §2 (role table, parsed by
// parsePermissionsDoc), §3 rules 5 and 7, §4.2 (union of assignments), §5 (403/404), §7.1 item 2h
// (customers and skin/health), docs/plan/erd.md decisions 29 (merge = merged_into_id) and 30
// (consent = latest record) and US-CUS-09/10. PURE: no database, no server, no production import
// (types only). It never reads role_permissions, customer_assignees, consents or the scope helpers
// of the API, so a scope widened anywhere (seed, migration, guard, SQL predicate) disagrees with it
// and turns the matrix red. The fixture tells it who is assigned to what, as built
// (`BuiltCustomer`).
import type { ChatActor, DocMatrix, Grants, TenantKey } from './chat-access.js';
import type { Scope } from './permission-world.js';

/** Column order of parsePermissionsDoc() (checked against SYSTEM_COLUMNS by the test). */
export const CUSTOMER_COLUMNS = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;

export type CustomerLoc = 'q1' | 'q3';
export type CustomerPermission =
  | 'customer.view'
  | 'customer.edit'
  | 'customer.phone.full'
  | 'customer.clinical.view'
  | 'customer.clinical.note';

/** A customer as the fixture built it: assignees named by actor key (or any other label). */
export interface BuiltCustomer {
  readonly key: string;
  readonly tenant: TenantKey;
  /** The customer's primary branch (customers.primary_branch_id). */
  readonly primary: CustomerLoc;
  readonly assignees: readonly { readonly label: string; readonly kind: 'sale' | 'technician' }[];
  /** The customer's own latest clinical_data consent record is `granted` (erd.md decision 30). */
  readonly consent: boolean;
  /** A customer merged into this one carries a `granted` clinical_data consent newer than every
   * record of this customer. erd.md §9 "Gộp": the kept profile reads `customer_id IN (kept, the
   * customers with merged_into_id = kept)` and "đồng ý hiệu lực xét bản ghi mới nhất trên cả tập
   * đó"; so the effective consent is `consent || mergedFromConsent` (the newest record of the
   * whole lineage is a grant either on this customer or on a merged one). Omitted = false. */
  readonly mergedFromConsent?: boolean;
  /** merged_into_id is set (erd.md decision 29). */
  readonly merged: boolean;
}

/** A customer as one actor sees it. */
export interface SeenCustomer {
  readonly key: string;
  readonly tenant: TenantKey;
  readonly primary: CustomerLoc;
  /** The actor is an assignee of the customer, of any kind. */
  readonly assigned: boolean;
  /** The effective consent on the merge lineage (erd.md decision 30, §9 "Gộp"). */
  readonly consent: boolean;
  readonly merged: boolean;
}

export const customerSeenBy = (c: BuiltCustomer, actorKey: string): SeenCustomer => ({
  key: c.key,
  tenant: c.tenant,
  primary: c.primary,
  assigned: c.assignees.some((x) => x.label === actorKey),
  consent: c.consent || c.mergedFromConsent === true,
  merged: c.merged,
});

/** Scope per assignment for `permission` (§2 for system roles; the custom role's own grants). */
function grantsOf(
  matrix: DocMatrix,
  actor: ChatActor,
  permission: string,
): { loc: string; scope: Scope }[] {
  return actor.assignments.flatMap((a) => {
    let scope: Scope | undefined;
    if (a.role === 'custom') {
      const custom: Grants | undefined = actor.customGrants;
      if (custom === undefined) {
        throw new Error(`fixture error: ${actor.key} holds a custom role without customGrants`);
      }
      scope = custom[permission];
    } else {
      scope = matrix[permission]?.[CUSTOMER_COLUMNS.indexOf(a.role)];
    }
    return scope === undefined ? [] : [{ loc: a.loc, scope }];
  });
}

/** §5: the functional permission is held at some scope (else 403 PERMISSION_DENIED). */
export const holdsCustomerPermission = (
  matrix: DocMatrix,
  actor: ChatActor,
  permission: CustomerPermission,
): boolean => grantsOf(matrix, actor, permission).length > 0;

/** `permission` reaches the customer (§1, §4.2; §5 and erd.md decision 29 for the exclusions). */
export function customerReach(
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  cust: SeenCustomer,
  permission: CustomerPermission,
): boolean {
  // §5: another tenant's record is never reached (RLS), whatever the scope.
  if (cust.tenant !== tenant) return false;
  // §7.1 item 2h ("id hồ sơ đã gộp → 404"), erd.md §9 "Gộp": a merged id is hidden from lists
  // and search and never served as itself. Assumption (the documents speak of 404 for skin/health
  // and of a redirect to the kept customer for the profile, US-CUS-02): the merged id is never
  // reached by any customer permission; the redirect is the kept customer's own reach, which a
  // route matrix checks on the kept customer, not here.
  if (cust.merged) return false;
  // §4.2: the union of every assignment holding `permission`.
  return grantsOf(matrix, actor, permission).some((g) => {
    // §1 `all`: the whole tenant.
    if (g.scope === 'all') return true;
    // §1/§4.2 `branch`: the branch of the assignment; chain-wide `branch` = every branch.
    // Assumption: a customer belongs to its primary branch (permissions.md §1 "branch_id = ANY",
    // CLAUDE.md "Khách thuộc tenant, có cơ sở chính"); history at other branches does not widen it.
    if (g.scope === 'branch') return g.loc === 'chain' || g.loc === cust.primary;
    // §1/§4.2 `assigned`: the actor is an assignee of the customer, any kind (§7.1 item 1: Sale,
    // KTV, bác sỹ quen), at any branch.
    if (g.scope === 'assigned') return cust.assigned;
    // §3 rule 7: `own` is not a scope of the customer permissions; it reaches nothing.
    return false;
  });
}

/** GET of the profile (and lists): customer.view reaches it (§2, §7.1 item 2h). */
export const customerVisible = (
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  cust: SeenCustomer,
): boolean => customerReach(matrix, tenant, actor, cust, 'customer.view');

/** Profile writes: customer.edit reaches it, within what customer.view shows (§7.1 item 2h;
 * assumption: an edit never reaches a customer the actor cannot see, as §3 rule 7 for chat.send
 * vs chat.view; no template has edit wider than view, so it only matters for custom roles). */
export const customerEditable = (
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  cust: SeenCustomer,
): boolean =>
  customerVisible(matrix, tenant, actor, cust) &&
  customerReach(matrix, tenant, actor, cust, 'customer.edit');

/** The full phone (US-CUS-04): customer.phone.full reaches it, within customer.view (assumption as
 * customerEditable: a phone of a customer the actor cannot open is never revealed). */
export const phoneFullVisible = (
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  cust: SeenCustomer,
): boolean =>
  customerVisible(matrix, tenant, actor, cust) &&
  customerReach(matrix, tenant, actor, cust, 'customer.phone.full');

/** GET /customers/:id/consents: read with customer.view (§7.1 item 2h, S3-12). */
export const consentReadable = customerVisible;

export type ClinicalOutcome = 'denied' | 'not_found' | 'consent_required' | 'ok';

/**
 * Skin/health reads (`view`: customer.clinical.view) and writes (`note`: customer.clinical.note),
 * §7.1 item 2h, US-CUS-09/10, in the order §5 and 2h give:
 * 1. customer.view or the clinical permission missing at every scope → `denied` (403);
 * 2. outside customer.view ∩ the clinical permission, merged, another tenant → `not_found` (404);
 * 3. no effective clinical_data consent → `consent_required` (409 CONSENT_REQUIRED, Q-28);
 * 4. otherwise `ok`.
 * Not modelled: the branch of record of a write (2h "cơ sở ghi nhận … phải được phạm vi
 * customer.clinical.note của người ghi phủ") is a request field, checked by the write matrix; and
 * recording or withdrawing a consent needs no prior consent (the caller reads `consent_required`
 * as in scope for that route).
 */
export function clinicalAccess(
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  cust: SeenCustomer,
  need: 'view' | 'note',
): ClinicalOutcome {
  const permission = need === 'view' ? 'customer.clinical.view' : 'customer.clinical.note';
  if (
    !holdsCustomerPermission(matrix, actor, 'customer.view') ||
    !holdsCustomerPermission(matrix, actor, permission)
  ) {
    return 'denied';
  }
  if (
    !customerVisible(matrix, tenant, actor, cust) ||
    !customerReach(matrix, tenant, actor, cust, permission)
  ) {
    return 'not_found';
  }
  return cust.consent ? 'ok' : 'consent_required';
}

/** A skin/health write is accepted (US-CUS-10): clinicalAccess(…, 'note') is `ok`. */
export const clinicalWritable = (
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  cust: SeenCustomer,
): boolean => clinicalAccess(matrix, tenant, actor, cust, 'note') === 'ok';
