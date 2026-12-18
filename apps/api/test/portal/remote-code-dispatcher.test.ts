// S11-04c: the remote code dispatcher over a real database (CLAUDE.md invariants 1, 5, 6, 7). The
// lookup and the delivery are fakes (no Redis traffic, no Zalo); everything else is real: portal
// settings, tenants, issueCode, envelopes, verifyCode. Synthetic phones, uids and globalIds only; none
// may reach a log line.
import type { KeyObject } from 'node:crypto';
import {
  normalizePhone,
  type PhoneLookupResult,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
  sendResultSchema,
  zaloVerifyBinding,
  zaloVerifyPayloadSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import type {
  DeliveryInput,
  DeliveryOutcome,
} from '../../src/modules/portal/auth/code-delivery.client.js';
import { customerProofKey } from '../../src/modules/portal/auth/customer-proof-crypto.js';
import { verifyCode } from '../../src/modules/portal/auth/customer-proof.repository.js';
import {
  DISPATCH_LIMITS,
  RemoteCodeDispatcher,
} from '../../src/modules/portal/auth/remote-code-dispatcher.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { config } from '../support/session-http.js';
import { seedAccount } from './portal-account.fixture.js';
import { portalWorld } from './portal.fixture.js';

// Holds portalState of chosen tenants (the first step of every dispatch) so a test can keep many
// dispatches in flight at once; every other call is the real thing.
const gate = vi.hoisted(() => ({ held: new Map<string, Promise<void>>() }));
vi.mock('../../src/modules/portal/portal-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/portal/portal-gate.js')>();
  const { sql: q } = await import('drizzle-orm');
  return {
    ...actual,
    portalState: async (tx: Tx) => {
      const { rows } = await tx.execute<{ t: string }>(
        q`SELECT current_setting('app.tenant_id') AS t`,
      );
      await gate.held.get(rows[0]!.t);
      return actual.portalState(tx);
    },
  };
});

type World = Awaited<ReturnType<typeof portalWorld>>;
type Input = Parameters<RemoteCodeDispatcher['dispatch']>[0];
let f: World;
let crypto: CryptoService;
let audit: AuditWriter;
let redis: Redis;
let phoneSeq = 0;
let codeSeq = 0;
const KEY: KeyObject = customerProofKey(config.auth!.jwtSecret);
const logs: string[] = [];
const freshPhone = () => `0937${String(phoneSeq++).padStart(6, '0')}`;
const e164Of = (national: string) => normalizePhone(national)!;
const uid = () => `synthetic-uid-${uuidv7().replaceAll('-', '')}`;
const gid = () => `synthetic-gid-${uuidv7().replaceAll('-', '')}`;

const putSettings = async (actor: 'owner' | 'ownerB', patch: Record<string, unknown>) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    ...patch,
  });
  expect(reply.status, reply.text).toBe(200);
};

interface Fakes {
  lookups: { tenantId: string; channelAccountId: string; phone: string }[];
  delivered: DeliveryInput[];
}
interface Options {
  found?: { uid: string; globalId: string | null };
  status?: Exclude<PhoneLookupResult['status'], 'found'>;
  delivery?: (input: DeliveryInput) => DeliveryOutcome | Promise<DeliveryOutcome>;
}
const sentOutcome = (i: DeliveryInput): DeliveryOutcome => ({
  kind: 'result',
  result: sendResultSchema.parse({
    status: 'sent',
    tenantId: i.tenantId,
    channelAccountId: i.channelAccountId,
    externalMessageId: i.requestId,
    externalEventId: null,
    cliMsgId: null,
    sentAt: null,
  }),
});
const failedOutcome = (i: DeliveryInput, error: string): DeliveryOutcome => ({
  kind: 'result',
  result: sendResultSchema.parse({
    status: 'failed',
    tenantId: i.tenantId,
    channelAccountId: i.channelAccountId,
    externalMessageId: i.requestId,
    error,
    retryable: false,
  }),
});

function build(options: Options = {}) {
  const seen: Fakes = { lookups: [], delivered: [] };
  const lookedUp = options.found ?? { uid: uid(), globalId: gid() };
  const dispatcher = new RemoteCodeDispatcher({
    crypto,
    key: KEY,
    redis,
    random: () => 100_000 + (codeSeq++ % 899_999),
    log: { log: (line) => void logs.push(line) },
    lookup: {
      lookup: async (input) => {
        seen.lookups.push(input);
        const result: PhoneLookupResult =
          options.status === undefined
            ? { ...input, status: 'found', ...lookedUp }
            : options.status === 'failed'
              ? { ...input, status: 'failed', reason: 'provider_error' }
              : { ...input, status: options.status };
        return { requestId: uuidv7(), result };
      },
    },
    deliver: async (input) => {
      seen.delivered.push(input);
      return (options.delivery ?? sentOutcome)(input);
    },
  });
  return { dispatcher, seen, lookedUp };
}
const input = (tenantId: string, national: string, purpose: 'register' | 'reset' = 'register') =>
  ({ tenantId, phone: new Sensitive(e164Of(national)), purpose }) satisfies Input;
/** Dispatches and waits for the background work (shutdown waits for in-flight dispatches). */
async function run(dispatcher: RemoteCodeDispatcher, ...inputs: Input[]) {
  const before = logs.length;
  for (const one of inputs) dispatcher.dispatch(one);
  await dispatcher.beforeApplicationShutdown();
  return logs.slice(before).map((line) => /outcome=(\w+)$/.exec(line)![1]);
}

type CodeRow = {
  id: string;
  source: string;
  purpose: string;
  sender_channel_account_id: string | null;
  lookup_uid: string | null;
  lookup_global_id: string | null;
  customer_account_id: string | null;
  invalidated_at: Date | null;
  consumed_at: Date | null;
};
const codeRows = (tenantId: string, national: string) =>
  withTenant(tenantId, async (tx) => {
    const bidx = await phoneBlindIndex(crypto, tx, tenantId, e164Of(national));
    const { rows } = await tx.execute<CodeRow>(sql`SELECT id, source, purpose,
      sender_channel_account_id, lookup_uid, lookup_global_id, customer_account_id, invalidated_at,
      consumed_at FROM customer_verification_codes WHERE phone_bidx = ${bidx} ORDER BY id`);
    return rows;
  });
const counts = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<Record<string, string>>(sql`SELECT
      (SELECT count(*) FROM messages) AS messages,
      (SELECT count(*) FROM conversations) AS conversations,
      (SELECT count(*) FROM outbox_events) AS outbox,
      (SELECT count(*) FROM audit_logs) AS audit`);
    return rows[0]!;
  });

beforeAll(async () => {
  f = await portalWorld();
  crypto = f.app.get(CryptoService, { strict: false });
  audit = f.app.get(AuditWriter, { strict: false });
  redis = new Redis({ ...redisOptions(config.redis), lazyConnect: true });
  redis.on('error', () => undefined);
  for (const [actor, sender] of [
    ['owner', f.acctOk],
    ['ownerB', f.acctB],
  ] as const)
    await putSettings(actor, { enabled: true, senderChannelAccountId: sender });
});
afterAll(async () => {
  redis?.disconnect();
  await f?.close();
});

describe('a found phone that is sent', () => {
  it('stores one live remote code, seals {code, uid} for the gateway and logs only ids', async () => {
    const national = freshPhone();
    const { dispatcher, seen, lookedUp } = build();
    const before = await counts(f.ta);
    expect(await run(dispatcher, input(f.ta, national))).toEqual(['sent']);
    // One dispatch writes no message, conversation or outbox event. Measured before verifyCode below,
    // which audits through the outbox on its own.
    expect(await counts(f.ta)).toMatchObject({
      messages: before.messages,
      conversations: before.conversations,
      outbox: before.outbox,
    });

    expect(seen.lookups).toEqual([
      { tenantId: f.ta, channelAccountId: f.acctOk, phone: e164Of(national) },
    ]);
    const rows = await codeRows(f.ta, national);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      source: 'remote',
      purpose: 'register',
      sender_channel_account_id: f.acctOk,
      lookup_uid: lookedUp.uid,
      lookup_global_id: lookedUp.globalId,
      customer_account_id: null,
      invalidated_at: null,
      consumed_at: null,
    });
    expect(seen.delivered).toHaveLength(1);
    const delivered = seen.delivered[0]!;
    expect(delivered).toMatchObject({
      tenantId: f.ta,
      channelAccountId: f.acctOk,
      requestId: row.id,
    });
    const payload = await withTenant(f.ta, async (tx) =>
      (await crypto.decrypt(tx, f.ta, zaloVerifyBinding(row.id), delivered.sealed))
        .reveal()
        .toString('utf8'),
    );
    const parsed = zaloVerifyPayloadSchema.parse(JSON.parse(payload));
    expect(parsed.uid).toBe(lookedUp.uid);
    // The code in the envelope is the one verifyCode accepts.
    const accepted = await withTenant(f.ta, async (tx) =>
      verifyCode(tx, {
        tenantId: f.ta,
        phoneBidx: await phoneBlindIndex(crypto, tx, f.ta, e164Of(national)),
        purpose: 'register',
        code: parsed.code,
        key: KEY,
        audit,
      }),
    );
    expect(accepted?.ticket).toBeTruthy();

    const text = logs.join('\n');
    for (const secret of [national, e164Of(national), parsed.code, lookedUp.uid, row.id])
      expect(text).not.toContain(secret);
    if (lookedUp.globalId !== null) expect(text).not.toContain(lookedUp.globalId);
    expect(logs.at(-1)).toBe(`portal.code_dispatch tenant=${f.ta} outcome=sent`);
  });

  it('omits the globalId when the lookup has none', async () => {
    const national = freshPhone();
    const { dispatcher } = build({ found: { uid: uid(), globalId: null } });
    expect(await run(dispatcher, input(f.ta, national))).toEqual(['sent']);
    expect((await codeRows(f.ta, national))[0]!.lookup_global_id).toBeNull();
  });

  it('writes no message, conversation, outbox or audit row', async () => {
    const before = await counts(f.ta);
    const { dispatcher } = build();
    expect(await run(dispatcher, input(f.ta, freshPhone()))).toEqual(['sent']);
    expect(await counts(f.ta)).toEqual(before);
  });
});

describe('a phone the directory already knows', () => {
  /** A customer of tenant A with this phone, plus the given Zalo users written directly. */
  async function seedKnown(
    national: string,
    zalo: {
      identities?: { accountId: string; uid: string }[];
      contacts?: { accountId: string; uid: string; globalId?: string; gone?: boolean }[];
    },
  ) {
    const customerId = uuidv7();
    await withTenant(f.ta, async (tx) => {
      const bidx = await phoneBlindIndex(crypto, tx, f.ta, e164Of(national));
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${customerId}, ${f.ta}, 'manual', 'Known customer')`);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, value_bidx)
        VALUES (${uuidv7()}, ${f.ta}, ${customerId}, 'phone', ${e164Of(national)}, ${bidx})`);
      for (const { accountId, uid: value } of zalo.identities ?? [])
        await tx.execute(sql`INSERT INTO customer_identities
          (id, tenant_id, customer_id, kind, value, channel_account_id)
          VALUES (${uuidv7()}, ${f.ta}, ${customerId}, 'zalo_uid', ${value}, ${accountId})`);
    });
    // spa_app only reads channel_contacts (the gateway writes it): seed it as the schema owner.
    for (const c of zalo.contacts ?? [])
      await asOwnerTenant(f.ta, (client) =>
        client.query(
          `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
             global_id, is_friend, last_synced_at, gone_at, customer_id)
           VALUES ($1, $2, $3, 'user', $4, $5, true, now(), $6, $7)`,
          [
            uuidv7(),
            f.ta,
            c.accountId,
            c.uid,
            c.globalId ?? null,
            c.gone ? new Date() : null,
            customerId,
          ],
        ),
      );
  }
  const sealedUid = (seen: Fakes, id: string) =>
    withTenant(
      f.ta,
      async (tx) =>
        zaloVerifyPayloadSchema.parse(
          JSON.parse(
            (await crypto.decrypt(tx, f.ta, zaloVerifyBinding(id), seen.delivered[0]!.sealed))
              .reveal()
              .toString('utf8'),
          ),
        ).uid,
    );

  it('uses the customer zalo_uid on the sender account and makes no lookup', async () => {
    const national = freshPhone();
    const known = uid();
    await seedKnown(national, { identities: [{ accountId: f.acctOk, uid: known }] });
    const { dispatcher, seen } = build();
    expect(await run(dispatcher, input(f.ta, national))).toEqual(['sent']);
    expect(seen.lookups).toEqual([]);
    const [row] = await codeRows(f.ta, national);
    expect(row).toMatchObject({ lookup_uid: known, sender_channel_account_id: f.acctOk });
    expect(await sealedUid(seen, row!.id)).toBe(known);
  });

  it('uses a live user contact of the sender account, with its globalId', async () => {
    const national = freshPhone();
    const known = uid();
    const globalId = gid();
    await seedKnown(national, { contacts: [{ accountId: f.acctOk, uid: known, globalId }] });
    const { dispatcher, seen } = build();
    expect(await run(dispatcher, input(f.ta, national))).toEqual(['sent']);
    expect(seen.lookups).toEqual([]);
    expect(await codeRows(f.ta, national)).toMatchObject([
      { lookup_uid: known, lookup_global_id: globalId },
    ]);
  });

  it('never takes a uid of another account of the tenant: it looks up', async () => {
    const national = freshPhone();
    await seedKnown(national, { identities: [{ accountId: f.acctDown, uid: uid() }] });
    const { dispatcher, seen, lookedUp } = build();
    expect(await run(dispatcher, input(f.ta, national))).toEqual(['sent']);
    expect(seen.lookups).toHaveLength(1);
    expect(await codeRows(f.ta, national)).toMatchObject([{ lookup_uid: lookedUp.uid }]);
  });

  it('ignores a contact that is gone: it looks up', async () => {
    const national = freshPhone();
    await seedKnown(national, { contacts: [{ accountId: f.acctOk, uid: uid(), gone: true }] });
    const { dispatcher, seen } = build();
    expect(await run(dispatcher, input(f.ta, national))).toEqual(['sent']);
    expect(seen.lookups).toHaveLength(1);
  });

  it('doubts two different uids on the sender account: it looks up', async () => {
    const national = freshPhone();
    await seedKnown(national, {
      identities: [{ accountId: f.acctOk, uid: uid() }],
      contacts: [{ accountId: f.acctOk, uid: uid() }],
    });
    const { dispatcher, seen } = build();
    expect(await run(dispatcher, input(f.ta, national))).toEqual(['sent']);
    expect(seen.lookups).toHaveLength(1);
  });

  it('looks up a phone without any customer', async () => {
    const { dispatcher, seen } = build();
    expect(await run(dispatcher, input(f.ta, freshPhone()))).toEqual(['sent']);
    expect(seen.lookups).toHaveLength(1);
  });
});

describe('outcomes of the delivery', () => {
  const notSent: [string, (i: DeliveryInput) => DeliveryOutcome][] = [
    ['not_accepted', () => ({ kind: 'not_accepted' })],
    ...['not_connected', 'rate_limited', 'blocked', 'invalid_recipient', 'temporary'].map(
      (error): [string, (i: DeliveryInput) => DeliveryOutcome] => [
        `failed ${error}`,
        (i) => failedOutcome(i, error),
      ],
    ),
  ];
  for (const [name, delivery] of notSent)
    it(`invalidates the code on a definite not-sent (${name}) and lets the next dispatch deliver`, async () => {
      const national = freshPhone();
      const { dispatcher, seen } = build({ delivery });
      expect(await run(dispatcher, input(f.ta, national))).toEqual(['not_sent']);
      const rows = await codeRows(f.ta, national);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.invalidated_at).not.toBeNull();
      expect(await run(dispatcher, input(f.ta, national))).toEqual(['not_sent']);
      expect(seen.delivered).toHaveLength(2);
      expect(await codeRows(f.ta, national)).toHaveLength(2);
    });

  const unknown: [
    string,
    (i: DeliveryInput) => DeliveryOutcome | Promise<DeliveryOutcome>,
    string,
  ][] = [
    ['failed unknown', (i) => failedOutcome(i, 'unknown'), 'unknown'],
    ['no_result', () => ({ kind: 'no_result' }), 'unknown'],
    ['a throw', () => Promise.reject(new Error('boom')), 'error'],
  ];
  for (const [name, delivery, outcome] of unknown)
    it(`keeps the code live on ${name} and skips the next dispatch`, async () => {
      const national = freshPhone();
      const { dispatcher, seen } = build({ delivery });
      expect(await run(dispatcher, input(f.ta, national))).toEqual([outcome]);
      const rows = await codeRows(f.ta, national);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.invalidated_at).toBeNull();
      expect(await run(dispatcher, input(f.ta, national))).toEqual(['skipped']);
      expect(seen.delivered).toHaveLength(1);
      expect(await codeRows(f.ta, national)).toHaveLength(1);
      expect(logs.join('\n')).not.toContain('boom');
    });
});

describe('lookup that is not found', () => {
  for (const status of ['not_found', 'blocked', 'rate_limited', 'not_connected', 'failed'] as const)
    it(`stores and sends nothing on ${status}`, async () => {
      const national = freshPhone();
      const { dispatcher, seen } = build({ status });
      expect(await run(dispatcher, input(f.ta, national))).toEqual(['lookup_failed']);
      expect(seen.delivered).toHaveLength(0);
      expect(await codeRows(f.ta, national)).toHaveLength(0);
    });
});

describe('when nothing is to be done', () => {
  it('skips, without a lookup, while the portal is disabled', async () => {
    const { dispatcher, seen } = build();
    await putSettings('owner', { enabled: false });
    try {
      expect(await run(dispatcher, input(f.ta, freshPhone()))).toEqual(['skipped']);
    } finally {
      await putSettings('owner', { enabled: true });
    }
    expect(seen.lookups).toHaveLength(0);
    expect(seen.delivered).toHaveLength(0);
  });

  it('skips, without a lookup, when no sender is set', async () => {
    const { dispatcher, seen } = build();
    await putSettings('owner', { senderChannelAccountId: null });
    try {
      expect(await run(dispatcher, input(f.ta, freshPhone()))).toEqual(['skipped']);
    } finally {
      await putSettings('owner', { senderChannelAccountId: f.acctOk });
    }
    expect(seen.lookups).toHaveLength(0);
  });

  it('skips, without a lookup, while the tenant is suspended', async () => {
    const { dispatcher, seen } = build();
    await setTenantStatus(f.ta, 'suspended');
    try {
      expect(await run(dispatcher, input(f.ta, freshPhone()))).toEqual(['skipped']);
    } finally {
      await setTenantStatus(f.ta, 'active');
    }
    expect(seen.lookups).toHaveLength(0);
    expect(seen.delivered).toHaveLength(0);
  });

  it('skips register for a phone that has an account, and reset for one that has none', async () => {
    const account = await seedAccount(crypto, f.ta, {
      phone: freshPhone(),
      password: 'Correct-horse-9',
    });
    const { dispatcher, seen } = build();
    const unknownPhone = freshPhone();
    expect(
      await run(
        dispatcher,
        input(f.ta, account.phone, 'register'),
        input(f.ta, unknownPhone, 'reset'),
      ),
    ).toEqual(['skipped', 'skipped']);
    expect(seen.lookups).toHaveLength(0);
    expect(await codeRows(f.ta, account.phone)).toHaveLength(0);
    expect(await codeRows(f.ta, unknownPhone)).toHaveLength(0);
  });

  it('issues a reset code bound to the account, which verify accepts', async () => {
    const account = await seedAccount(crypto, f.ta, {
      phone: freshPhone(),
      password: 'Correct-horse-9',
    });
    const { dispatcher, seen } = build();
    expect(await run(dispatcher, input(f.ta, account.phone, 'reset'))).toEqual(['sent']);
    const rows = await codeRows(f.ta, account.phone);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: 'reset', customer_account_id: account.accountId });
    const delivered = seen.delivered[0]!;
    const { code } = zaloVerifyPayloadSchema.parse(
      JSON.parse(
        await withTenant(f.ta, async (tx) =>
          (await crypto.decrypt(tx, f.ta, zaloVerifyBinding(rows[0]!.id), delivered.sealed))
            .reveal()
            .toString('utf8'),
        ),
      ),
    );
    const ticket = await withTenant(f.ta, async (tx) =>
      verifyCode(tx, {
        tenantId: f.ta,
        phoneBidx: await phoneBlindIndex(crypto, tx, f.ta, account.phone),
        purpose: 'reset',
        code,
        key: KEY,
        audit,
      }),
    );
    expect(ticket?.ticket).toBeTruthy();
  });
});

describe('concurrency and tenants', () => {
  it('two concurrent dispatches of one phone deliver once and store one row', async () => {
    const national = freshPhone();
    const { dispatcher, seen } = build();
    const outcomes = await run(dispatcher, input(f.ta, national), input(f.ta, national));
    expect(outcomes.sort()).toEqual(['sent', 'skipped']);
    expect(seen.delivered).toHaveLength(1);
    expect(await codeRows(f.ta, national)).toHaveLength(1);
  });

  it('a live code of tenant A does not block tenant B, which uses only its own sender', async () => {
    const national = freshPhone();
    const a = build();
    expect(await run(a.dispatcher, input(f.ta, national))).toEqual(['sent']);
    const b = build();
    expect(await run(b.dispatcher, input(f.tb, national))).toEqual(['sent']);
    expect(b.seen.lookups).toEqual([
      { tenantId: f.tb, channelAccountId: f.acctB, phone: e164Of(national) },
    ]);
    expect(b.seen.delivered[0]).toMatchObject({ tenantId: f.tb, channelAccountId: f.acctB });
    expect(await codeRows(f.ta, national)).toHaveLength(1);
    expect(await codeRows(f.tb, national)).toHaveLength(1);
  });

  it('answers busy to the 5th concurrent dispatch of a tenant', async () => {
    let release!: () => void;
    gate.held.set(f.ta, new Promise<void>((resolve) => (release = resolve)));
    const { dispatcher, seen } = build();
    const before = logs.length;
    try {
      for (let i = 0; i < DISPATCH_LIMITS.perTenant + 1; i++)
        dispatcher.dispatch(input(f.ta, freshPhone()));
      expect(logs.slice(before)).toEqual([`portal.code_dispatch tenant=${f.ta} outcome=busy`]);
    } finally {
      gate.held.delete(f.ta);
      release();
    }
    await dispatcher.beforeApplicationShutdown();
    expect(seen.delivered).toHaveLength(DISPATCH_LIMITS.perTenant);
  });

  it('answers busy to the 33rd dispatch overall', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const tenants = Array.from({ length: DISPATCH_LIMITS.total / DISPATCH_LIMITS.perTenant }, () =>
      uuidv7(),
    );
    for (const tenantId of tenants) gate.held.set(tenantId, hold);
    const { dispatcher } = build();
    const before = logs.length;
    try {
      for (const tenantId of tenants)
        for (let i = 0; i < DISPATCH_LIMITS.perTenant; i++)
          dispatcher.dispatch(input(tenantId, freshPhone()));
      expect(logs.slice(before)).toEqual([]);
      dispatcher.dispatch(input(f.ta, freshPhone()));
      expect(logs.slice(before)).toEqual([`portal.code_dispatch tenant=${f.ta} outcome=busy`]);
    } finally {
      for (const tenantId of tenants) gate.held.delete(tenantId);
      release();
    }
    await dispatcher.beforeApplicationShutdown();
  });

  it('waits for in-flight work on shutdown', async () => {
    let release!: () => void;
    gate.held.set(f.ta, new Promise<void>((resolve) => (release = resolve)));
    const national = freshPhone();
    const { dispatcher, seen } = build();
    dispatcher.dispatch(input(f.ta, national));
    let done = false;
    const shutdown = dispatcher.beforeApplicationShutdown().then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(done).toBe(false);
    gate.held.delete(f.ta);
    release();
    await shutdown;
    expect(seen.delivered).toHaveLength(1);
    expect(await codeRows(f.ta, national)).toHaveLength(1);
  });
});
