// S34-02b; US-CUS-22; permissions.md §7.1 item 2j; CLAUDE.md invariants 1, 2, 3, 5, 7. Whether the
// caller may look a phone up on one Zalo account, decided in full before a lookup is spent (30 per
// hour and account) and again on its answer. Runs inside the caller's withTenant (RLS underneath);
// no lock and no network here. The phone, its blind index and the uid stay on the server.
import {
  API_ERROR_CODES,
  CUSTOMER_ERROR_CODES,
  CUSTOMER_OUTREACH_ERROR_CODES,
  type CustomerZaloLookupAccount,
  type CustomerZaloLookupBody,
  maskPhonesInText,
  needsReconnect,
  normalizePhone,
  type Scope,
  scopeOf,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { CustomerAccess } from '../../customer/customer-scope.js';
import { editScopeOf, phoneBlindIndex } from '../../customer/customer-write.service.js';
import { phoneOwner } from '../../customer/zalo-profile-link.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import { conversationAccessOf } from '../conversation-scope.js';
import { assertCanSend } from '../send/outbound.repository.js';
import {
  accessOf,
  accountRows,
  type OutreachCaller,
  requireCustomer,
} from './outreach.repository.js';

export interface LookupQuestion {
  readonly kind: 'ask';
  readonly accountId: string;
  /** Null when the phone was typed: nobody in the CRM has it yet. */
  readonly customerId: string | null;
  readonly phone: string;
  readonly bidx: Buffer;
  /** The account's own uid: looking up the spa's own number finds the spa itself. */
  readonly selfUid: string | null;
}
/** `known`: the customer already has a thread or an identity on the account, nothing to look up. */
export type LookupPlan = { readonly kind: 'known' } | LookupQuestion;

/** A typed phone ends in a new customer: the caller must be able to create one and read it back
 * (as CustomerWriteService.create). Returns their customer.edit scope. */
export function assertCanCreate({ effective }: OutreachCaller): Scope {
  const edit = editScopeOf(effective);
  const view = scopeOf(effective, 'customer.view');
  if (view === undefined || (!view.all && !view.assigned))
    throw new AppException(403, PERMISSION_DENIED);
  return edit;
}

/** The accounts a typed phone may be looked up on (no customer yet, so nothing is spent). No queue
 * reach: the new customer gets the caller as `sale`, so an account reached only through the queue
 * would cost a lookup and then 404 on confirm. */
export async function listNewPhoneAccounts(
  tx: Tx,
  caller: OutreachCaller,
): Promise<CustomerZaloLookupAccount[]> {
  const access = accessOf(caller);
  assertCanCreate(caller);
  conversationAccessOf(caller.effective, access.send.userId);
  const rows = await accountRows(tx, { ...access.send, queueReach: undefined }, null);
  return rows.map((row) => ({
    channelAccountId: row.accountId,
    displayName: row.displayName === null ? null : maskPhonesInText(row.displayName),
    needsReconnect: needsReconnect(row.sessionState, row.statusReason),
  }));
}

/** The E.164 phone of the customer: the picked identity (404 when it is not theirs), else the
 * oldest; 409 when there is none to look up. */
async function customerPhone(
  tx: Tx,
  customerId: string,
  identityId: string | undefined,
): Promise<string> {
  const picked = identityId === undefined ? sql`` : sql`AND i.id = ${identityId}::uuid`;
  const { rows } = await tx.execute<{ value: string }>(sql`SELECT i.value
    FROM customer_identities i
    WHERE i.tenant_id = current_setting('app.tenant_id')::uuid
      AND i.customer_id = ${customerId}::uuid AND i.kind = 'phone' ${picked}
    ORDER BY i.created_at, i.id LIMIT 1`);
  if (identityId !== undefined && rows.length === 0) throw scopedNotFound();
  const phone = rows[0] === undefined ? undefined : normalizePhone(rows[0].value);
  if (phone === undefined)
    throw new AppException(409, CUSTOMER_OUTREACH_ERROR_CODES.CUSTOMER_PHONE_MISSING);
  return phone;
}

type Target =
  | { readonly customerId: null; readonly phone: string }
  | { readonly customerId: string; readonly identityId: string | undefined };

/** Whose phone it is: a customer the caller sees (404), or a typed one they may add (403, 400). */
async function targetOf(
  tx: Tx,
  caller: OutreachCaller,
  access: CustomerAccess,
  body: CustomerZaloLookupBody,
): Promise<Target> {
  if ('customerId' in body) {
    const customerId = await requireCustomer(tx, access, body.customerId);
    return { customerId, identityId: body.phoneIdentityId };
  }
  assertCanCreate(caller);
  const phone = normalizePhone(body.phone);
  if (phone === undefined) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
  return { customerId: null, phone };
}

/** Everything that can refuse a lookup, permissions first, in the order of §7.1 item 2j. */
export async function planLookup(
  tx: Tx,
  caller: OutreachCaller,
  body: CustomerZaloLookupBody,
  crypto: CryptoService,
  tenantId: string,
): Promise<LookupPlan> {
  const access = accessOf(caller);
  const target = await targetOf(tx, caller, access.customer, body);
  const { customerId } = target;
  if (!z.uuid().safeParse(body.channelAccountId).success) throw scopedNotFound();
  const accountId = body.channelAccountId.toLowerCase();
  const row = foundInScope(await accountRows(tx, access.send, customerId, accountId));
  conversationAccessOf(caller.effective, access.send.userId);
  if (row.conversationId !== null || row.uid !== null) return { kind: 'known' };
  assertCanSend(row);

  const phone =
    target.customerId === null
      ? target.phone
      : await customerPhone(tx, target.customerId, target.identityId);
  const bidx = await phoneBlindIndex(crypto, tx, tenantId, phone);
  // No id and no hint of the profile, whether or not the caller may see it.
  if (customerId === null && (await phoneOwner(tx, bidx)) !== null)
    throw new AppException(409, CUSTOMER_ERROR_CODES.PHONE_EXISTS);
  const { rows } = await tx.execute<{ selfUid: string | null }>(sql`SELECT self_uid AS "selfUid"
    FROM channel_accounts WHERE id = ${accountId}::uuid`);
  return { kind: 'ask', accountId, customerId, phone, bidx, selfUid: rows[0]?.selfUid ?? null };
}

export interface LocalProfile {
  readonly displayName: string | null;
  readonly storageKey: string | null;
}

/** What this account already knows of the uid: the synced contact's name, else the identity's, and
 * the stored avatar. */
export async function localProfile(tx: Tx, accountId: string, uid: string): Promise<LocalProfile> {
  const { rows } = await tx.execute<{ displayName: string | null; storageKey: string | null }>(sql`
    SELECT COALESCE(
        (SELECT c.display_name FROM channel_contacts c
          WHERE c.tenant_id = t.id AND c.channel_account_id = ${accountId}::uuid
            AND c.kind = 'user' AND c.external_id = ${uid}),
        (SELECT i.display_name FROM customer_identities i
          WHERE i.tenant_id = t.id AND i.channel_account_id = ${accountId}::uuid
            AND i.kind = 'zalo_uid' AND i.value = ${uid})) AS "displayName",
      (SELECT v.storage_key FROM channel_avatars v
        WHERE v.tenant_id = t.id AND v.channel_account_id = ${accountId}::uuid
          AND v.kind = 'user' AND v.external_id = ${uid}) AS "storageKey"
    FROM (SELECT current_setting('app.tenant_id')::uuid AS id) t`);
  return rows[0] ?? { displayName: null, storageKey: null };
}
