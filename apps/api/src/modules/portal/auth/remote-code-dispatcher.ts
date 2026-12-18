// Remote verification code dispatch (S11-04c; CLAUDE.md invariants 1, 5, 6, 7, 8). Plugs into the
// seam of POST /portal/auth/start: phone lookup on the sender account of the tenant, a fresh code
// stored as a keyed digest, then the sealed {code, uid} pushed to the gateway of that account, which
// sends the fixed message through its queue. dispatch() returns at once and never throws; the handler
// never learns the outcome. No transaction is open across the lookup or the delivery. Nothing here
// logs a phone, index, uid, globalId, code, code id, sealed blob or error text: one line per
// dispatch through the allowlist logger (tenant id, outcome, reused). A proven uid of an earlier
// consumed code is reused instead of a new findUser only when findReusableLookup allows it, and is
// re-checked under the advisory lock; any doubt or error means a real lookup (S24-01b).
import { randomInt } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { BeforeApplicationShutdown } from '@nestjs/common';
import { type AppLogger, LOG } from '@spamkt/logger';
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
  type ReusableLookup,
  findAccountIdByPhone,
  findReusableLookup,
  invalidateCodeById,
  issueCode,
  type LookupAtInput,
  lockCodeIdentity,
  remoteResendBlocked,
} from './customer-proof.repository.js';

export type DispatchOutcome =
  'sent' | 'not_sent' | 'unknown' | 'skipped' | 'lookup_failed' | 'busy' | 'error';

/** In-flight dispatches: each one holds a lookup (up to 10 s) and a delivery (up to 150 s). */
export const DISPATCH_LIMITS = { perTenant: 4, total: 32 } as const;
const SHUTDOWN_WAIT_MS = 5_000;

interface Plan {
  readonly tenantId: string;
  readonly purpose: Input['purpose'];
  readonly e164: string;
  readonly sender: string;
  readonly bidx: Buffer;
  readonly accountId: string | undefined;
}

interface Issued {
  readonly codeId: string;
  readonly sealed: Buffer;
}

interface RunResult {
  readonly outcome: DispatchOutcome;
  readonly reused: boolean;
}

type Input = Parameters<PortalAuthStartDispatcher['dispatch']>[0];

export interface RemoteCodeDispatcherDeps {
  readonly crypto: CryptoService;
  readonly key: KeyObject;
  readonly lookup: Pick<PhoneLookupClient, 'lookup'>;
  readonly redis: Redis;
  readonly deliver?: (input: DeliveryInput) => Promise<DeliveryOutcome>;
  /** A number in [0, 1_000_000). */
  readonly random?: () => number;
  readonly log: Pick<AppLogger, 'info'>;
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
  readonly #log: Pick<AppLogger, 'info'>;
  readonly #inflight = new Set<Promise<void>>();
  readonly #perTenant = new Map<string, number>();
  #total = 0;

  constructor(deps: RemoteCodeDispatcherDeps) {
    this.#crypto = deps.crypto;
    this.#key = deps.key;
    this.#lookup = deps.lookup;
    this.#deliver = deps.deliver ?? ((input) => deliverCode(deps.redis, input));
    this.#random = deps.random ?? (() => randomInt(0, 1_000_000));
    this.#log = deps.log;
  }

  dispatch(input: Input): void {
    try {
      const tenantId = input.tenantId;
      const mine = this.#perTenant.get(tenantId) ?? 0;
      if (this.#total >= DISPATCH_LIMITS.total || mine >= DISPATCH_LIMITS.perTenant) {
        this.#note(tenantId, 'busy', false);
        return;
      }
      this.#total += 1;
      this.#perTenant.set(tenantId, mine + 1);
      const task: Promise<void> = this.#run(input)
        .catch((): RunResult => ({ outcome: 'error', reused: false }))
        .then(({ outcome, reused }) => {
          this.#total -= 1;
          const left = (this.#perTenant.get(tenantId) ?? 1) - 1;
          if (left <= 0) this.#perTenant.delete(tenantId);
          else this.#perTenant.set(tenantId, left);
          this.#note(tenantId, outcome, reused);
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

  #note(tenantId: string, outcome: DispatchOutcome, reused: boolean): void {
    try {
      this.#log.info(LOG.portalCodeDispatch, { tenantId, outcome, reused });
    } catch {
      // a failing logger must not fail the dispatch
    }
  }

  async #run(input: Input): Promise<RunResult> {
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
      return { sender, bidx, accountId };
    });
    if (plan === undefined) return { outcome: 'skipped', reused: false };
    const { sender, bidx, accountId } = plan;
    const p: Plan = { tenantId, purpose, e164, sender, bidx, accountId };

    // 2. A proven uid of an earlier consumed code (own transaction: a failed statement must not
    //    abort another one). Any error means no candidate.
    const candidate = await withTenant(tenantId, (tx) =>
      findReusableLookup(tx, bidx, sender),
    ).catch((): ReusableLookup | undefined => undefined);
    let issued: Issued | 'skipped' | 'stale' | undefined;
    let reused = false;
    if (candidate !== undefined) {
      issued = await this.#issue(
        p,
        {
          uid: candidate.uid,
          globalId: candidate.globalId,
          lookupAt: { copyOf: candidate.lookupAt },
        },
        candidate,
      ).catch((): 'stale' => 'stale');
      reused = issued !== 'stale' && issued !== 'skipped';
    }

    // 3. Otherwise ask the sender account's Zalo who owns the phone (outside any transaction).
    if (candidate === undefined || issued === 'stale') {
      const { result } = await this.#lookup.lookup({
        tenantId,
        channelAccountId: sender,
        phone: e164,
      });
      if (result.status !== 'found') return { outcome: 'lookup_failed', reused: false };
      issued = await this.#issue(p, {
        uid: result.uid,
        globalId: result.globalId,
        lookupAt: 'now', // only because `lookup` returned `found`
      });
      reused = false;
    }
    if (issued === undefined || issued === 'skipped' || issued === 'stale') {
      return { outcome: 'skipped', reused: false };
    }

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
      const { codeId } = issued;
      await withTenant(tenantId, (tx) => invalidateCodeById(tx, codeId)).catch(() => undefined);
    }
    return { outcome: delivery, reused };
  }

  /**
   * Stores the code and seals what the gateway needs; nothing leaves before this commits. With
   * `expect` (a reused uid) the evidence is checked again under the advisory lock: a change means
   * 'stale' and nothing is stored.
   */
  async #issue(
    p: Plan,
    evidence: { uid: string; globalId: string | null; lookupAt: LookupAtInput },
    expect?: ReusableLookup,
  ): Promise<Issued | 'skipped' | 'stale'> {
    const { tenantId, purpose, e164, sender, bidx, accountId } = p;
    return withTenant(tenantId, async (tx) => {
      await lockCodeIdentity(tx, tenantId, bidx, purpose);
      if (
        (await remoteResendBlocked(tx, bidx, purpose)) ||
        (await findAccountIdByPhone(tx, bidx)) !== accountId
      ) {
        return 'skipped';
      }
      if (expect !== undefined) {
        const again = await findReusableLookup(tx, bidx, sender);
        if (again?.uid !== expect.uid || again.lookupAt !== expect.lookupAt) return 'stale';
      }
      const code = String(this.#random()).padStart(6, '0');
      const codeId = await issueCode(tx, this.#crypto, this.#key, {
        tenantId,
        phoneE164: new Sensitive(e164),
        purpose,
        source: 'remote',
        code,
        senderChannelAccountId: sender,
        lookupUid: evidence.uid,
        lookupAt: evidence.lookupAt,
        ...(evidence.globalId === null ? {} : { lookupGlobalId: evidence.globalId }),
        ...(accountId === undefined ? {} : { customerAccountId: accountId }),
      });
      const sealed = await this.#crypto.encrypt(
        tx,
        tenantId,
        zaloVerifyBinding(codeId),
        new Sensitive(Buffer.from(JSON.stringify({ code, uid: evidence.uid }))),
      );
      return { codeId, sealed };
    });
  }
}
