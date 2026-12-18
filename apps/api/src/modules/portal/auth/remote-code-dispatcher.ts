// Remote verification code dispatch (S11-04c; CLAUDE.md invariants 1, 5, 6, 7, 8). Plugs into the
// seam of POST /portal/auth/start: phone lookup on the sender account of the tenant, a fresh code
// stored as a keyed digest, then the sealed {code, uid} pushed to the gateway of that account, which
// sends the fixed message through its queue. dispatch() returns at once and never throws; the handler
// never learns the outcome. No transaction is open across the lookup or the delivery. Nothing here
// logs a phone, index, uid, globalId, code, code id, sealed blob or error text: one line per
// dispatch with the tenant id and the outcome.
import { randomInt } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { type BeforeApplicationShutdown, Logger } from '@nestjs/common';
import { zaloVerifyBinding } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import type { PhoneLookupClient } from '../../channel/phone-lookup.client.js';
import { phoneBlindIndex } from '../../customer/customer-write.service.js';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../../platform/crypto/sensitive.js';
import { withTenant } from '../../../platform/db/index.js';
import { portalState } from '../portal-gate.js';
import { findSettings } from '../portal-settings.repository.js';
import type { PortalAuthStartDispatcher } from './auth-start-dispatcher.js';
import { type DeliveryOutcome, type DeliveryInput, deliverCode } from './code-delivery.client.js';
import {
  findAccountIdByPhone,
  invalidateCodeById,
  issueCode,
  lockCodeIdentity,
  remoteResendBlocked,
} from './customer-proof.repository.js';
import { findKnownZaloContact } from './known-zalo-contact.js';

export type DispatchOutcome =
  'sent' | 'not_sent' | 'unknown' | 'skipped' | 'lookup_failed' | 'busy' | 'error';

/** In-flight dispatches: each one holds a lookup (up to 10 s) and a delivery (up to 150 s). */
export const DISPATCH_LIMITS = { perTenant: 4, total: 32 } as const;
const SHUTDOWN_WAIT_MS = 5_000;

type Input = Parameters<PortalAuthStartDispatcher['dispatch']>[0];

export interface RemoteCodeDispatcherDeps {
  readonly crypto: CryptoService;
  readonly key: KeyObject;
  readonly lookup: Pick<PhoneLookupClient, 'lookup'>;
  readonly redis: Redis;
  readonly deliver?: (input: DeliveryInput) => Promise<DeliveryOutcome>;
  /** A number in [0, 1_000_000). */
  readonly random?: () => number;
  readonly log?: { log(message: string): void };
}

function classify(outcome: DeliveryOutcome): 'sent' | 'not_sent' | 'unknown' {
  if (outcome.kind === 'not_accepted') return 'not_sent'; // the core fenced it: it never goes out
  if (outcome.kind === 'no_result') return 'unknown'; // the gateway may have sent it
  const { result } = outcome;
  if (result.status === 'sent') return 'sent';
  return result.error === 'unknown' ? 'unknown' : 'not_sent';
}

export class RemoteCodeDispatcher implements PortalAuthStartDispatcher, BeforeApplicationShutdown {
  readonly #crypto: CryptoService;
  readonly #key: KeyObject;
  readonly #lookup: Pick<PhoneLookupClient, 'lookup'>;
  readonly #deliver: (input: DeliveryInput) => Promise<DeliveryOutcome>;
  readonly #random: () => number;
  readonly #log: { log(message: string): void };
  readonly #inflight = new Set<Promise<void>>();
  readonly #perTenant = new Map<string, number>();
  #total = 0;

  constructor(deps: RemoteCodeDispatcherDeps) {
    this.#crypto = deps.crypto;
    this.#key = deps.key;
    this.#lookup = deps.lookup;
    this.#deliver = deps.deliver ?? ((input) => deliverCode(deps.redis, input));
    this.#random = deps.random ?? (() => randomInt(0, 1_000_000));
    this.#log = deps.log ?? new Logger('RemoteCodeDispatcherService');
  }

  dispatch(input: Input): void {
    try {
      const tenantId = input.tenantId;
      const mine = this.#perTenant.get(tenantId) ?? 0;
      if (this.#total >= DISPATCH_LIMITS.total || mine >= DISPATCH_LIMITS.perTenant) {
        this.#note(tenantId, 'busy');
        return;
      }
      this.#total += 1;
      this.#perTenant.set(tenantId, mine + 1);
      const task: Promise<void> = this.#run(input)
        .catch((): DispatchOutcome => 'error')
        .then((outcome) => {
          this.#total -= 1;
          const left = (this.#perTenant.get(tenantId) ?? 1) - 1;
          if (left <= 0) this.#perTenant.delete(tenantId);
          else this.#perTenant.set(tenantId, left);
          this.#note(tenantId, outcome);
        })
        .catch(() => undefined)
        .finally(() => {
          this.#inflight.delete(task);
        });
      this.#inflight.add(task);
    } catch {
      // dispatch never throws: the handler already answered.
    }
  }

  /** Lets in-flight dispatches finish (up to 5 seconds) before the connections close. */
  async beforeApplicationShutdown(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
    });
    try {
      await Promise.race([Promise.allSettled([...this.#inflight]), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  #note(tenantId: string, outcome: DispatchOutcome): void {
    try {
      this.#log.log(`portal.code_dispatch tenant=${tenantId} outcome=${outcome}`);
    } catch {
      // a failing logger must not fail the dispatch
    }
  }

  async #run(input: Input): Promise<DispatchOutcome> {
    const { tenantId, purpose } = input;
    const e164 = input.phone.reveal();

    // 1. Is there anything to do? (portal available, a sender, the right account state, no live code)
    const plan = await withTenant(tenantId, async (tx) => {
      if ((await portalState(tx)) !== 'available') return undefined;
      const sender = (await findSettings(tx, false))?.senderChannelAccountId;
      if (sender === null || sender === undefined) return undefined;
      const bidx = await phoneBlindIndex(this.#crypto, tx, tenantId, e164);
      const accountId = await findAccountIdByPhone(tx, bidx);
      if (purpose === 'register' ? accountId !== undefined : accountId === undefined) {
        return undefined;
      }
      if (await remoteResendBlocked(tx, bidx, purpose)) return undefined;
      // The tenant's own directory first: a customer with this phone who already holds one Zalo
      // user on the sender account needs no `findUser` lookup (A16 budget).
      const known = await findKnownZaloContact(tx, bidx, sender);
      return { sender, bidx, accountId, known };
    });
    if (plan === undefined) return 'skipped';
    const { sender, bidx, accountId, known } = plan;

    // 2. Known in the directory: use it. Otherwise ask the sender account's Zalo who owns the phone
    // (outside any transaction).
    let uid: string;
    let globalId: string | null;
    if (known !== undefined) {
      ({ uid, globalId } = known);
    } else {
      const { result } = await this.#lookup.lookup({
        tenantId,
        channelAccountId: sender,
        phone: e164,
      });
      if (result.status !== 'found') return 'lookup_failed';
      ({ uid, globalId } = result);
    }

    // 3. Store the code and seal what the gateway needs; nothing leaves before this commits.
    const issued = await withTenant(tenantId, async (tx) => {
      await lockCodeIdentity(tx, tenantId, bidx, purpose);
      if (
        (await remoteResendBlocked(tx, bidx, purpose)) ||
        (await findAccountIdByPhone(tx, bidx)) !== accountId
      ) {
        return undefined;
      }
      const code = String(this.#random()).padStart(6, '0');
      const codeId = await issueCode(tx, this.#crypto, this.#key, {
        tenantId,
        phoneE164: new Sensitive(e164),
        purpose,
        source: 'remote',
        code,
        senderChannelAccountId: sender,
        lookupUid: uid,
        ...(globalId === null ? {} : { lookupGlobalId: globalId }),
        ...(accountId === undefined ? {} : { customerAccountId: accountId }),
      });
      const sealed = await this.#crypto.encrypt(
        tx,
        tenantId,
        zaloVerifyBinding(codeId),
        new Sensitive(Buffer.from(JSON.stringify({ code, uid }))),
      );
      return { codeId, sealed };
    });
    if (issued === undefined) return 'skipped';

    // 4. Deliver. A throw leaves the code live: the gateway may already hold the command.
    const delivery = classify(
      await this.#deliver({
        tenantId,
        channelAccountId: sender,
        requestId: issued.codeId,
        sealed: issued.sealed,
      }),
    );

    // 5. A definite "not sent" frees the customer to ask again at once.
    if (delivery === 'not_sent') {
      await withTenant(tenantId, (tx) => invalidateCodeById(tx, issued.codeId)).catch(
        () => undefined,
      );
    }
    return delivery;
  }
}
