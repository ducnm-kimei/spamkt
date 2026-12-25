// S34-02b, S34-02c; US-CUS-22; permissions.md §7.1 item 2j; CLAUDE.md invariants 1, 2, 5, 7, 8. Staff
// look a phone up on one Zalo account. Check, ask Zalo outside any transaction, then audit and check
// again: a caller who lost access meanwhile gets the refusal, not the person, and the lookup stays
// audited. The person found is kept in a sealed ticket; the client gets its code, a masked name and
// a photo. Confirming turns that code into a conversation, everything checked once more; the ticket
// is kept, so a repeated confirm gives the same conversation. Nothing is logged: the phone, the uid,
// the globalId and the code never leave this flow.
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type ConfirmCustomerZaloLookupResult,
  confirmCustomerZaloLookupBodySchema,
  confirmCustomerZaloLookupResultSchema,
  type CustomerZaloLookupAccountList,
  customerZaloLookupAccountListSchema,
  CUSTOMER_OUTREACH_ERROR_CODES,
  type CustomerZaloLookupBody,
  customerZaloLookupBodySchema,
  type CustomerZaloLookupResult,
  customerZaloLookupResultSchema,
  type CustomerZaloLookupStatus,
  isPlatformBlockedGlobalId,
  type MediaFetch,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { MediaStorage } from '../../../platform/storage/media-storage.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import { isBlockedThread } from '../../channel/blocked-contacts.js';
import type { PhoneLookupClient } from '../../channel/phone-lookup.client.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import type { InboxActor } from '../inbox.service.js';
import { createSafeMediaFetch } from '../media/safe-fetch.js';
import { foundProfile } from './found-profile.js';
import {
  LOOKUP_TICKET_LIFE_MS,
  type LookupMiss,
  putLookupTicket,
  readLookupMiss,
  readLookupTicket,
  rememberLookupMiss,
} from './lookup-ticket.js';
import { accessOf, type OutreachCaller } from './outreach.repository.js';
import { confirmLookup } from './phone-lookup-confirm.repository.js';
import {
  localProfile,
  listNewPhoneAccounts,
  type LocalProfile,
  type LookupPlan,
  type LookupQuestion,
  planLookup,
} from './phone-lookup.repository.js';

type MissStatus = Exclude<CustomerZaloLookupStatus, 'found' | 'known'>;
type Person = { readonly uid: string; readonly globalId: string | null };
/** `system`: Zalo's own accounts and the account itself are nobody to message. */
type Outcome =
  | { readonly kind: 'person'; readonly person: Person }
  | { readonly kind: 'system' }
  | { readonly kind: 'miss'; readonly status: MissStatus; readonly reused: boolean };
type Settled = {
  readonly outcome: Outcome;
  readonly again: LookupPlan | AppException;
  readonly local: LocalProfile | null;
};

const SYSTEM: Outcome = { kind: 'system' };
const without = (status: Exclude<CustomerZaloLookupStatus, 'found'>): CustomerZaloLookupResult =>
  customerZaloLookupResultSchema.parse({
    status,
    lookupId: null,
    expiresAt: null,
    displayName: null,
    avatarUrl: null,
  });

export class PhoneLookupService {
  private readonly fetch: MediaFetch = createSafeMediaFetch();

  constructor(
    private readonly audit: AuditWriter,
    private readonly crypto: CryptoService,
    private readonly client: Pick<PhoneLookupClient, 'lookup'>,
    private readonly redis: Redis,
    private readonly storage: MediaStorage | null,
  ) {}

  /** The accounts a typed phone may be looked up on; read only. */
  async accounts(actor: InboxActor): Promise<CustomerZaloLookupAccountList> {
    return withTenant(actor.tenantId, async (tx) =>
      customerZaloLookupAccountListSchema.parse({
        items: await listNewPhoneAccounts(tx, await this.caller(tx, actor)),
      }),
    );
  }

  async lookup(
    actor: InboxActor,
    rawBody: unknown,
    context: AuditContext,
  ): Promise<CustomerZaloLookupResult> {
    const body = customerZaloLookupBodySchema.safeParse(rawBody ?? {});
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const plan = await withTenant(actor.tenantId, (tx) => this.plan(tx, actor, body.data));
    if (plan.kind === 'known') return without('known');

    const answer = (await this.remembered(actor, plan)) ?? (await this.ask(actor, plan));
    const { outcome, again, local } = await withTenant(actor.tenantId, (tx) =>
      this.settle(tx, actor, body.data, plan, answer, context),
    );
    if (again instanceof AppException) throw again;
    if (outcome.kind === 'miss') await this.remember(actor, plan, outcome);
    if (again.kind === 'known') return without('known');
    if (outcome.kind === 'system') return without('not_found');
    if (outcome.kind === 'miss') return without(outcome.status);
    // The customer's phone changed meanwhile: what was found is not about their phone any more.
    if (again.phone !== plan.phone || local === null) return without('failed');
    return this.found(actor, body.data, plan, outcome.person, local);
  }

  /** Links the person of a lookup code to the customer (or creates them) and opens the thread. */
  async confirm(
    actor: InboxActor,
    rawBody: unknown,
    context: AuditContext,
  ): Promise<ConfirmCustomerZaloLookupResult> {
    const body = confirmCustomerZaloLookupBodySchema.safeParse(rawBody ?? {});
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const { lookupId, fullName } = body.data;
    const { tenantId } = actor;
    const found = await readLookupTicket(this.redis, actor, lookupId).catch(() => {
      throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE);
    });
    const { audit, crypto } = this;
    const result = await withTenant(tenantId, async (tx) => {
      const caller = await this.caller(tx, actor);
      // The permissions before the code: a caller without them learns nothing about it.
      accessOf(caller);
      if (found.kind === 'missing') throw scopedNotFound();
      if (found.kind === 'expired')
        throw new AppException(409, CUSTOMER_OUTREACH_ERROR_CODES.ZALO_LOOKUP_EXPIRED);
      const { ticket } = found;
      return confirmLookup(tx, { audit, crypto, caller, tenantId, ticket, fullName, context });
    });
    // Refused only now: the conflict and its audit row are committed for a manager to resolve.
    if (result.kind === 'conflict')
      throw new AppException(409, CUSTOMER_OUTREACH_ERROR_CODES.ZALO_IDENTITY_CONFLICT);
    const { conversationId, customerId, created } = result;
    return confirmCustomerZaloLookupResultSchema.parse({ conversationId, customerId, created });
  }

  /** The caller with the permissions read in this transaction. */
  private async caller(tx: Tx, { userId }: InboxActor): Promise<OutreachCaller> {
    const loaded = await loadEffectivePermissions(tx, userId);
    if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    return { userId, effective: loaded.effective };
  }

  /** The checks of planLookup with the permissions read in this transaction. */
  private async plan(tx: Tx, actor: InboxActor, body: CustomerZaloLookupBody): Promise<LookupPlan> {
    return planLookup(tx, await this.caller(tx, actor), body, this.crypto, actor.tenantId);
  }

  private missKey(actor: InboxActor, { accountId, bidx }: LookupQuestion) {
    return { tenantId: actor.tenantId, channelAccountId: accountId, bidx };
  }

  /** A recent miss for the same phone, so it is not asked again; Redis down: none. */
  private async remembered(actor: InboxActor, plan: LookupQuestion): Promise<Outcome | null> {
    const status = await readLookupMiss(this.redis, this.missKey(actor, plan)).catch(() => null);
    return status === null ? null : { kind: 'miss', status, reused: true };
  }

  private async remember(
    actor: InboxActor,
    plan: LookupQuestion,
    { status, reused }: Extract<Outcome, { kind: 'miss' }>,
  ): Promise<void> {
    if (reused || (status !== 'not_found' && status !== 'blocked')) return;
    const miss: LookupMiss = status;
    await rememberLookupMiss(this.redis, this.missKey(actor, plan), miss).catch(() => undefined);
  }

  private async ask(actor: InboxActor, plan: LookupQuestion): Promise<Outcome> {
    const { result } = await this.client.lookup({
      tenantId: actor.tenantId,
      channelAccountId: plan.accountId,
      phone: plan.phone,
    });
    if (result.status !== 'found') return { kind: 'miss', status: result.status, reused: false };
    const { uid, globalId } = result;
    return isPlatformBlockedGlobalId(globalId) || uid === plan.selfUid
      ? SYSTEM
      : { kind: 'person', person: { uid, globalId } };
  }

  /** Audits the lookup and checks the caller again. A refusal is returned, not thrown: the lookup
   * was made, so its audit row must commit. */
  private async settle(
    tx: Tx,
    actor: InboxActor,
    body: CustomerZaloLookupBody,
    plan: LookupQuestion,
    answer: Outcome,
    context: AuditContext,
  ): Promise<Settled> {
    const outcome =
      answer.kind === 'person' && (await isBlockedThread(tx, plan.accountId, answer.person.uid))
        ? SYSTEM
        : answer;
    const codes = { person: 'found', system: 'system_account' } as const;
    await this.audit.record(tx, {
      action: 'customer.zalo_lookup',
      actor: { kind: 'user', id: actor.userId },
      objectId: plan.accountId,
      after: {
        ...(plan.customerId === null ? {} : { customerId: plan.customerId }),
        outcome: outcome.kind === 'miss' ? outcome.status : codes[outcome.kind],
        reused: outcome.kind === 'miss' && outcome.reused,
      },
      context,
    });
    const again = await this.plan(tx, actor, body).catch((error: unknown) => {
      if (error instanceof AppException) return error;
      throw error;
    });
    const local =
      outcome.kind === 'person' ? await localProfile(tx, plan.accountId, outcome.person.uid) : null;
    return { outcome, again, local };
  }

  private async found(
    actor: InboxActor,
    body: CustomerZaloLookupBody,
    plan: LookupQuestion,
    { uid, globalId }: Person,
    local: LocalProfile,
  ): Promise<CustomerZaloLookupResult> {
    const { tenantId, userId } = actor;
    const { accountId, customerId, phone } = plan;
    const profile = await foundProfile(
      { redis: this.redis, storage: this.storage, fetch: this.fetch },
      { tenantId, accountId, uid, local },
    );
    // The name and photo may take seconds: a caller refused by now gets no code and no person.
    const last = await withTenant(tenantId, (tx) => this.plan(tx, actor, body));
    if (last.kind === 'known') return without('known');
    if (last.phone !== phone) return without('failed');
    const expiresAt = Date.now() + LOOKUP_TICKET_LIFE_MS;
    const lookupId = await putLookupTicket(this.redis, {
      tenantId,
      userId,
      channelAccountId: accountId,
      customerId,
      phone,
      uid,
      globalId,
      displayName: profile.rawName,
      expiresAt,
    }).catch(() => null);
    // Without a stored ticket there is nothing to confirm.
    if (lookupId === null) return without('failed');
    return customerZaloLookupResultSchema.parse({
      status: 'found',
      lookupId,
      expiresAt: new Date(expiresAt).toISOString(),
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
    });
  }
}
