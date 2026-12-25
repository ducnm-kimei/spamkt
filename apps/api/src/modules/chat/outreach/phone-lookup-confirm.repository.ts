// S34-02c; US-CUS-22; permissions.md §7.1 items 2i, 2j; ADR 0003 M13, M17, M18; CLAUDE.md invariants
// 1, 2, 5, 6, 7, 8. Turns a lookup ticket into an open conversation inside the caller's withTenant:
// the Zalo person joins the customer looked up, or the customer created from the typed phone. All
// or nothing, except a conflict between two profiles, which is recorded and answered as such.
// - Every scope is checked again: the ticket says who was found, never what the caller may do.
// - Lock order (erd.md §19): lockRegisterIdentity takes the first lock of the transaction (account
//   FOR SHARE, globalId, phone), then customers, then the conversation. Two people confirming the
//   same phone queue on it and end on one profile.
// - Nothing is sent. No phone, uid, globalId or name in an audit row or an error.
import { CUSTOMER_ERROR_CODES, CUSTOMER_OUTREACH_ERROR_CODES } from '@spamkt/shared';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import { phoneBlindIndex } from '../../customer/customer-write.service.js';
import { findEditableCustomer } from '../../customer/definitions.repository.js';
import {
  applyZaloDisplayName,
  markProfileLookup,
  phoneOwner,
} from '../../customer/zalo-profile-link.js';
import {
  lockRegisterIdentity,
  type RegisterProof,
  resolveRegisterLink,
} from '../../portal/auth/customer-register-link.js';
import { foundInScope } from '../../rbac/scope-sql.js';
import { insertSelfSaleAssignee } from '../assignees/assignee-writes.js';
import { conversationAccessOf } from '../conversation-scope.js';
import type { LookupTicket } from './lookup-ticket.js';
import {
  accessOf,
  accountRows,
  openCustomerConversation,
  type OutreachCaller,
  requireCustomer,
} from './outreach.repository.js';
import { assertCanCreate } from './phone-lookup.repository.js';

export interface ConfirmLookupInput {
  readonly audit: AuditWriter;
  readonly crypto: CryptoService;
  readonly caller: OutreachCaller;
  readonly tenantId: string;
  readonly ticket: LookupTicket;
  /** The name of a customer created here; an existing one is never renamed. */
  readonly fullName: string | undefined;
  readonly context: AuditContext;
}
export type ConfirmLookupResult =
  | {
      readonly kind: 'opened';
      readonly conversationId: string;
      readonly customerId: string;
      readonly created: boolean;
    }
  /** Return it, never throw inside the transaction: the conflict rows must commit. */
  | { readonly kind: 'conflict' };

const expired = () => new AppException(409, CUSTOMER_OUTREACH_ERROR_CODES.ZALO_LOOKUP_EXPIRED);

/** The checks of planLookup, on the ticket. Returns the caller's customer.edit scope when the phone
 * was typed, null when it is a customer's. */
async function checkScopes(tx: Tx, caller: OutreachCaller, ticket: LookupTicket) {
  const { customerId, channelAccountId } = ticket;
  const access = accessOf(caller);
  const edit = customerId === null ? assertCanCreate(caller) : null;
  if (customerId !== null) await requireCustomer(tx, access.customer, customerId);
  // Before anything can be committed, a conflict included.
  foundInScope(await accountRows(tx, access.send, customerId, channelAccountId));
  conversationAccessOf(caller.effective, access.send.userId);
  return { access, edit };
}

export async function confirmLookup(
  tx: Tx,
  input: ConfirmLookupInput,
): Promise<ConfirmLookupResult> {
  const { audit, crypto, caller, tenantId, ticket, context } = input;
  const { channelAccountId: accountId, uid } = ticket;
  const { access, edit } = await checkScopes(tx, caller, ticket);
  const { userId } = access.send;
  const actor = { kind: 'user', id: userId } as const;

  // The key service is asked before any lock is held.
  const phoneBidx = await phoneBlindIndex(crypto, tx, tenantId, ticket.phone);
  const proof: RegisterProof = {
    source: 'remote',
    senderChannelAccountId: accountId,
    lookupUid: uid,
    lookupGlobalId: ticket.globalId,
    counterCustomerId: null,
    phoneBidx,
    phoneE164: new Sensitive(ticket.phone),
  };
  await lockRegisterIdentity(tx, proof);
  // The phone left the customer since the lookup: the person found is not about them any more.
  if (ticket.customerId !== null && (await phoneOwner(tx, phoneBidx)) !== ticket.customerId)
    throw expired();

  const link = await resolveRegisterLink(tx, proof, input.fullName ?? null, 'manual');
  if (link.kind === 'conflict') {
    await audit.record(tx, {
      action: 'customer.zalo_link',
      actor,
      objectId: accountId,
      after: {
        outcome: 'conflict',
        ...(ticket.customerId === null ? {} : { customerId: ticket.customerId }),
      },
      context,
    });
    return { kind: 'conflict' };
  }

  const { customerId, via, phoneAdded, uidAdded, globalIdAdded } = link;
  if (via === 'counter') throw new Error('PHONE_LOOKUP_LINK_UNEXPECTED');
  const created = via === 'created';
  // phoneAdded: the phone was removed after the check above; it is not put back.
  if (ticket.customerId !== null && (customerId !== ticket.customerId || phoneAdded))
    throw expired();
  if (created) {
    // W2: whoever adds the customer looks after them, a chain-wide manager included.
    await insertSelfSaleAssignee(tx, customerId, userId);
    await audit.record(tx, {
      action: 'customer.assignee_added',
      actor,
      objectId: customerId,
      after: { userId, kind: 'sale', mode: 'auto' },
      context,
    });
    await audit.record(tx, {
      action: 'customer.created',
      actor,
      objectId: customerId,
      after: { source: 'manual', withPhone: true },
      context,
    });
  } else if (edit !== null) {
    // The typed phone or the person turned out to be a customer's: only one the caller may edit,
    // else the answer of a phone already taken, which says nothing about the profile.
    await findEditableCustomer(tx, access.customer, edit, customerId).catch((error: unknown) => {
      throw error instanceof AppException && error.getStatus() === 404
        ? new AppException(409, CUSTOMER_ERROR_CODES.PHONE_EXISTS)
        : error;
    });
  }
  await applyZaloDisplayName(tx, { accountId, uid, displayName: ticket.displayName });
  // The profile sweep fills the name and photo the lookup did not get.
  if (uidAdded) await markProfileLookup(tx, { accountId, uid, status: 'pending' });
  await audit.record(tx, {
    action: 'customer.zalo_link',
    actor,
    objectId: accountId,
    after: { outcome: 'linked', customerId, via, phoneAdded, uidAdded, globalIdAdded },
    context,
  });
  // Any refusal here rolls everything back, a customer just created included.
  // The thread of the person looked up, not of another uid the customer has on this account.
  const conversationId = await openCustomerConversation(
    tx,
    audit,
    caller,
    customerId,
    accountId,
    uid,
  );
  return { kind: 'opened', conversationId, customerId, created };
}
