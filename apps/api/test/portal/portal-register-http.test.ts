// S11-05b: customer portal auth/register over real HTTP + database (CLAUDE.md invariants 1, 4, 5, 7,
// 8; ADR 0003 M13, M17, A1, A11, A17). Tickets come from issueCode + the real /auth/verify.
// Synthetic phones, UIDs, globalIds, codes and passwords only; none may reach a log, an audit row,
// an outbox row, a conflict row or a response.
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  maskPhone,
  normalizePhone,
  PORTAL_SESSION_COOKIE,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { lockAccount } from '../../src/modules/channel/inbound/ingest.js';
import { findOrCreateCustomer } from '../../src/modules/chat/inbound/thread.repository.js';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import {
  customerProofKey,
  digestSecretToken,
} from '../../src/modules/portal/auth/customer-proof-crypto.js';
import { issueCode } from '../../src/modules/portal/auth/customer-proof.repository.js';
import { PortalModule } from '../../src/modules/portal/portal.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { config } from '../support/session-http.js';
import { seedAccount } from './portal-account.fixture.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
type Server = Awaited<ReturnType<typeof createApp>>;
type Host = 'a' | 'b' | 'c';
const HOST: Record<Host, string> = {
  a: 'register-a.spa.localhost',
  b: 'register-b.spa.localhost',
  c: 'register-c.spa.localhost',
};
const KEY = customerProofKey(config.auth!.jwtSecret);
const NAME = 'Nguyen Thi Register';
const PASS = 'Register-pass-7x';
const OLD = 'Correct-horse-9';
const TERMS = 'terms-2026-12';
let f: World;
let app: Server;
let port = 0;
let ipSeq = 0;
let phoneSeq = 0;
let codeSeq = 0;
let crypto: CryptoService;
const logs: string[] = [];

const freshIp = () => `203.0.113.${(ipSeq++ % 250) + 1}`;
const freshPhone = () => `0938${String(phoneSeq++).padStart(6, '0')}`;
const e164Of = (national: string) => normalizePhone(national)!;
const uid = () => `synthetic-uid-${uuidv7().replaceAll('-', '')}`;
const gid = () => `synthetic-gid-${uuidv7().replaceAll('-', '')}`;
const tenantOf = (host: Host) => ({ a: f.ta, b: f.tb, c: f.tc })[host];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const start = async (override: Partial<typeof config> = {}) => {
  const hosts = { [HOST.a]: f.ta, [HOST.b]: f.tb, [HOST.c]: f.tc } as Record<string, string>;
  const server = await createApp(
    { ...config, trustProxy: ['loopback'], ...override },
    createLogger('debug', {
      write: (line) => {
        logs.push(String(line));
      },
    }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? f.ta,
      },
    },
  );
  await server.listen(0, '127.0.0.1');
  return { server, port: (server.getHttpServer().address() as AddressInfo).port };
};
const call = (
  host: Host,
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; ip?: string; at?: number } = {},
) =>
  send(opts.at ?? port, method, `${HOST[host]}:${opts.at ?? port}`, path, {
    headers: {
      'x-forwarded-for': opts.ip ?? freshIp(),
      ...(opts.cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${opts.cookie}` }),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
const registerBody = (ticket: string, over: Record<string, unknown> = {}) => ({
  ticket,
  fullName: NAME,
  password: PASS,
  termsVersion: TERMS,
  acceptTerms: true,
  ...over,
});
const register = (host: Host, ticket: string, over: Record<string, unknown> = {}, ip?: string) =>
  call(host, 'POST', '/portal/auth/register', {
    body: registerBody(ticket, over),
    ...(ip ? { ip } : {}),
  });
const login = (phone: string, password: string, host: Host = 'a') =>
  call(host, 'POST', '/portal/auth/login', { body: { phone, password } });
const me = (cookie: string, host: Host = 'a') => call(host, 'GET', '/portal/me', { cookie });
const problem = (reply: Reply) => JSON.parse(reply.text) as { code: string };
const bodyOf = (reply: Reply) => reply.text.replace(/"requestId":"[^"]*"/, '');
const cookieOf = (reply: Reply) =>
  ([] as string[])
    .concat(reply.headers['set-cookie'] ?? [])
    .find((line) => line.startsWith(`${PORTAL_SESSION_COOKIE}=`));
const tokenOf = (reply: Reply) => cookieOf(reply)!.split(';')[0]!.split('=')[1]!;

const putSettings = async (actor: 'owner' | 'ownerB', patch: Record<string, unknown>) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled: true,
    ...patch,
  });
  expect(reply.status, reply.text).toBe(200);
};

interface ProofSpec {
  phone: string;
  host?: Host;
  source?: 'remote' | 'counter';
  uid?: string | null;
  g?: string | null;
  customerId?: string;
}
/** A real ticket: a register code issued for the spec and exchanged through /auth/verify. */
async function ticketFor(spec: ProofSpec): Promise<string> {
  const host = spec.host ?? 'a';
  const tenantId = tenantOf(host);
  const code = String(100000 + (codeSeq++ % 899999));
  const counter = spec.source === 'counter';
  await withTenant(tenantId, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId,
      phoneE164: new Sensitive(e164Of(spec.phone)),
      purpose: 'register',
      source: counter ? 'counter' : 'remote',
      code,
      ...(counter
        ? {
            issuedBy: f.actors[host === 'a' ? 'owner' : 'ownerB'].userId,
            customerId: spec.customerId!,
          }
        : {
            senderChannelAccountId: host === 'a' ? f.acctOk : f.acctB,
            ...(spec.uid === null ? {} : { lookupUid: spec.uid ?? uid() }),
            ...(spec.g === null ? {} : { lookupGlobalId: spec.g ?? gid() }),
          }),
    }),
  );
  const reply = await call(host, 'POST', '/portal/auth/verify', {
    body: { phone: spec.phone, purpose: 'register', code },
  });
  expect(reply.status, reply.text).toBe(200);
  return (JSON.parse(reply.text) as { ticket: string }).ticket;
}
/** A reset ticket of an existing account, through the real /auth/verify. */
async function resetTicketOf(phone: string, accountId: string): Promise<string> {
  const code = String(100000 + (codeSeq++ % 899999));
  await withTenant(f.ta, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId: f.ta,
      phoneE164: new Sensitive(e164Of(phone)),
      purpose: 'reset',
      source: 'remote',
      code,
      customerAccountId: accountId,
      senderChannelAccountId: f.acctOk,
      lookupUid: uid(),
    }),
  );
  const reply = await call('a', 'POST', '/portal/auth/verify', {
    body: { phone, purpose: 'reset', code },
  });
  expect(reply.status, reply.text).toBe(200);
  return (JSON.parse(reply.text) as { ticket: string }).ticket;
}
/** A register ticket of a counter code that expires in one second (inserted directly). */
async function shortTicket(phone: string, customerId: string): Promise<string> {
  const code = String(100000 + (codeSeq++ % 899999));
  const codeId = await withTenant(f.ta, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId: f.ta,
      phoneE164: new Sensitive(e164Of(phone)),
      purpose: 'register',
      source: 'counter',
      code,
      issuedBy: f.actors.owner.userId,
      customerId,
    }),
  );
  const token = randomBytes(32).toString('base64url');
  await withTenant(f.ta, async (tx) => {
    const bidx = await phoneBlindIndex(crypto, tx, f.ta, e164Of(phone));
    await tx.execute(sql`UPDATE customer_verification_codes SET consumed_at = now()
      WHERE id = ${codeId}::uuid`);
    await tx.execute(sql`INSERT INTO customer_verification_tickets
      (id, tenant_id, verification_code_id, purpose, phone_bidx, token_digest, expires_at)
      VALUES (${uuidv7()}::uuid, ${f.ta}::uuid, ${codeId}::uuid, 'register', ${bidx},
        ${digestSecretToken(token)}, now() + interval '1 second')`);
  });
  return token;
}

interface Seed {
  name?: string;
  phone?: string;
  uids?: { accountId: string; uid: string }[];
  g?: { value: string; accountId: string };
}
async function seedCustomer(tenantId: string, seed: Seed = {}): Promise<string> {
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${id}::uuid, ${tenantId}::uuid, 'manual', ${seed.name ?? 'Seeded Profile'})`);
    if (seed.phone !== undefined) {
      const e164 = e164Of(seed.phone);
      const bidx = await phoneBlindIndex(crypto, tx, tenantId, e164);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, value_bidx)
        VALUES (${uuidv7()}::uuid, ${tenantId}::uuid, ${id}::uuid, 'phone', ${e164}, ${bidx})`);
    }
    for (const { accountId, uid: value } of seed.uids ?? [])
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, channel_account_id)
        VALUES (${uuidv7()}::uuid, ${tenantId}::uuid, ${id}::uuid, 'zalo_uid', ${value},
          ${accountId}::uuid)`);
    if (seed.g)
      await tx.execute(sql`INSERT INTO customer_global_ids
        (tenant_id, global_id, customer_id, source_channel_account_id)
        VALUES (${tenantId}::uuid, ${seed.g.value}, ${id}::uuid, ${seed.g.accountId}::uuid)`);
  });
  return id;
}

const rowsOf = <T extends Record<string, unknown>>(tenantId: string, query: SQL) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const customersOfPhone = (tenantId: string, national: string) =>
  rowsOf<{ id: string; source: string; full_name: string | null }>(
    tenantId,
    sql`SELECT c.id, c.source, c.full_name FROM customer_identities i
      JOIN customers c ON (c.tenant_id, c.id) = (i.tenant_id, i.customer_id)
      WHERE i.kind = 'phone' AND i.value = ${e164Of(national)}`,
  );
const identitiesOf = (tenantId: string, customerId: string) =>
  rowsOf<{ kind: string; value: string; channel_account_id: string | null }>(
    tenantId,
    sql`SELECT kind, value, channel_account_id FROM customer_identities
      WHERE customer_id = ${customerId}::uuid ORDER BY kind, channel_account_id, value`,
  );
const customerCount = async (tenantId: string) =>
  (await rowsOf<{ n: number }>(tenantId, sql`SELECT count(*)::int AS n FROM customers`))[0]!.n;
const accountsOfPhone = (tenantId: string, national: string) =>
  withTenant(tenantId, async (tx) => {
    const bidx = await phoneBlindIndex(crypto, tx, tenantId, e164Of(national));
    return (
      await tx.execute<{
        id: string;
        customer_id: string;
        terms_version: string;
        terms_accepted_at: Date | null;
      }>(sql`SELECT id, customer_id, terms_version, terms_accepted_at FROM customer_accounts
        WHERE phone_bidx = ${bidx}`)
    ).rows;
  });
const accountsOfCustomer = (tenantId: string, customerId: string) =>
  rowsOf<{ id: string }>(
    tenantId,
    sql`SELECT id FROM customer_accounts WHERE customer_id = ${customerId}::uuid`,
  );
const ticketState = async (tenantId: string, ticket: string) =>
  (
    await rowsOf<{
      consumed_at: Date | null;
      invalidated_at: Date | null;
      code_id: string;
    }>(
      tenantId,
      sql`SELECT consumed_at, invalidated_at, verification_code_id AS code_id
        FROM customer_verification_tickets WHERE token_digest = ${digestSecretToken(ticket)}`,
    )
  )[0]!;
const auditsOf = (tenantId: string, action: string, objectId: string) =>
  rowsOf<{ after: Record<string, unknown> | null; text: string }>(
    tenantId,
    sql`SELECT after, audit_logs::text AS text FROM audit_logs
      WHERE action = ${action} AND object_id = ${objectId}::uuid`,
  );
const conflictsOf = (tenantId: string, customerId: string) =>
  rowsOf<{ kind: string; text: string }>(
    tenantId,
    sql`SELECT kind, customer_identity_conflicts::text AS text FROM customer_identity_conflicts
      WHERE customer_id = ${customerId}::uuid OR other_customer_id = ${customerId}::uuid`,
  );
const sessionsOf = (tenantId: string, accountId: string) =>
  rowsOf<{ id: string }>(
    tenantId,
    sql`SELECT id FROM customer_sessions WHERE customer_account_id = ${accountId}::uuid`,
  );
const owners = (tenantId: string, accountId: string, value: string) =>
  rowsOf<{ customer_id: string }>(
    tenantId,
    sql`SELECT customer_id FROM customer_identities
      WHERE kind = 'zalo_uid' AND channel_account_id = ${accountId}::uuid AND value = ${value}`,
  );

beforeAll(async () => {
  f = await portalWorld();
  await putSettings('owner', { termsVersion: TERMS });
  await putSettings('ownerB', { termsVersion: TERMS });
  ({ server: app, port } = await start());
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await app?.close();
  await f?.close();
});

describe('auth/register: linking', () => {
  it('registers a new phone from a remote proof: account, customer, session, audit, outbox', async () => {
    const phone = freshPhone();
    const [u, g] = [uid(), gid()];
    const ticket = await ticketFor({ phone, uid: u, g });
    const reply = await register('a', ticket);
    expect(reply.status, reply.text).toBe(204);
    const cookie = tokenOf(reply);
    expect(cookieOf(reply)).toMatch(/HttpOnly/i);

    const customers = await customersOfPhone(f.ta, phone);
    expect(customers).toHaveLength(1);
    expect(customers[0]).toMatchObject({ source: 'customer_app', full_name: NAME });
    const customerId = customers[0]!.id;
    const accounts = await accountsOfPhone(f.ta, phone);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ customer_id: customerId, terms_version: TERMS });
    expect(accounts[0]!.terms_accepted_at).not.toBeNull();

    const profile = await me(cookie);
    expect(profile.status, profile.text).toBe(200);
    expect(JSON.parse(profile.text)).toEqual({
      account: { phoneMasked: maskPhone(e164Of(phone)), termsVersion: TERMS },
      customer: { displayName: NAME },
    });
    expect(await identitiesOf(f.ta, customerId)).toEqual([
      { kind: 'phone', value: e164Of(phone), channel_account_id: null },
      { kind: 'zalo_uid', value: u, channel_account_id: f.acctOk },
    ]);
    expect(
      await rowsOf(f.ta, sql`SELECT customer_id FROM customer_global_ids WHERE global_id = ${g}`),
    ).toEqual([{ customer_id: customerId }]);
    expect((await login(phone, PASS)).status).toBe(204);
    const state = await ticketState(f.ta, ticket);
    expect(state.consumed_at).not.toBeNull();
    expect(await auditsOf(f.ta, 'portal.registered', accounts[0]!.id)).toMatchObject([
      {
        after: {
          via: 'created',
          source: 'remote',
          phoneAdded: true,
          uidAdded: true,
          globalIdAdded: true,
        },
      },
    ]);
    expect(
      (
        await rowsOf<{ payload: unknown }>(
          f.ta,
          sql`SELECT payload FROM outbox_events WHERE event_type = 'customer.created'
            AND payload->>'customerId' = ${customerId}`,
        )
      ).map((e) => e.payload),
    ).toEqual([{ customerId, source: 'customer_app' }]);
  });

  it('puts the account on the staff profile that owns the phone and keeps its name', async () => {
    const phone = freshPhone();
    const staff = await seedCustomer(f.ta, { name: 'Staff Written Name', phone });
    const before = await customerCount(f.ta);
    const reply = await register('a', await ticketFor({ phone }), { fullName: 'Someone Else' });
    expect(reply.status, reply.text).toBe(204);
    expect(await customerCount(f.ta)).toBe(before);
    expect((await accountsOfPhone(f.ta, phone))[0]!.customer_id).toBe(staff);
    expect((await customersOfPhone(f.ta, phone)).map((c) => c.full_name)).toEqual([
      'Staff Written Name',
    ]);
    expect((await me(tokenOf(reply))).status).toBe(200);
  });

  it('links a customer who chatted on another account by globalId and adds the second UID', async () => {
    const phone = freshPhone();
    const [uB, uA, g] = [uid(), uid(), gid()];
    const chatted = await seedCustomer(f.ta, {
      uids: [{ accountId: f.acctDown, uid: uB }],
      g: { value: g, accountId: f.acctDown },
    });
    const reply = await register('a', await ticketFor({ phone, uid: uA, g }));
    expect(reply.status, reply.text).toBe(204);
    expect((await customersOfPhone(f.ta, phone)).map((c) => c.id)).toEqual([chatted]);
    expect(await identitiesOf(f.ta, chatted)).toEqual([
      { kind: 'phone', value: e164Of(phone), channel_account_id: null },
      ...[
        { kind: 'zalo_uid', value: uA, channel_account_id: f.acctOk },
        { kind: 'zalo_uid', value: uB, channel_account_id: f.acctDown },
      ].sort((x, y) => (x.channel_account_id! < y.channel_account_id! ? -1 : 1)),
    ]);
    const account = (await accountsOfPhone(f.ta, phone))[0]!;
    expect(account.customer_id).toBe(chatted);
    expect((await auditsOf(f.ta, 'portal.registered', account.id))[0]!.after).toMatchObject({
      via: 'global_id',
      uidAdded: true,
      phoneAdded: true,
      globalIdAdded: false,
    });
  });

  it('links by Zalo UID when the proof has no globalId', async () => {
    const phone = freshPhone();
    const u = uid();
    const owner = await seedCustomer(f.ta, { uids: [{ accountId: f.acctOk, uid: u }] });
    const reply = await register('a', await ticketFor({ phone, uid: u, g: null }));
    expect(reply.status, reply.text).toBe(204);
    const account = (await accountsOfPhone(f.ta, phone))[0]!;
    expect(account.customer_id).toBe(owner);
    expect((await auditsOf(f.ta, 'portal.registered', account.id))[0]!.after).toMatchObject({
      via: 'zalo_uid',
      phoneAdded: true,
      uidAdded: false,
      globalIdAdded: false,
    });
  });

  it('creates a profile with the phone and UID when the proof has no globalId and nothing matches', async () => {
    const phone = freshPhone();
    const u = uid();
    const reply = await register('a', await ticketFor({ phone, uid: u, g: null }));
    expect(reply.status, reply.text).toBe(204);
    const customers = await customersOfPhone(f.ta, phone);
    expect(customers).toHaveLength(1);
    expect(await identitiesOf(f.ta, customers[0]!.id)).toEqual([
      { kind: 'phone', value: e164Of(phone), channel_account_id: null },
      { kind: 'zalo_uid', value: u, channel_account_id: f.acctOk },
    ]);
    const account = (await accountsOfPhone(f.ta, phone))[0]!;
    expect(account.customer_id).toBe(customers[0]!.id);
  });

  it('never links across tenants: the same phone, UID and globalId in tenant B stay untouched', async () => {
    const phone = freshPhone();
    const [u, g] = [uid(), gid()];
    const foreign = await seedCustomer(f.tb, {
      name: 'Tenant B Profile',
      phone,
      uids: [{ accountId: f.acctB, uid: u }],
      g: { value: g, accountId: f.acctB },
    });
    const beforeIdentities = await identitiesOf(f.tb, foreign);
    const beforeCount = await customerCount(f.tb);
    const reply = await register('a', await ticketFor({ phone, uid: u, g }));
    expect(reply.status, reply.text).toBe(204);
    const account = (await accountsOfPhone(f.ta, phone))[0]!;
    expect(account.customer_id).not.toBe(foreign);
    expect((await auditsOf(f.ta, 'portal.registered', account.id))[0]!.after).toMatchObject({
      via: 'created',
    });
    expect(await identitiesOf(f.tb, foreign)).toEqual(beforeIdentities);
    expect(await customerCount(f.tb)).toBe(beforeCount);
    expect(await accountsOfPhone(f.tb, phone)).toHaveLength(0);
  });
});

describe('auth/register: counter proof', () => {
  it('puts the account on the customer of the code and adds the phone', async () => {
    const phone = freshPhone();
    const customer = await seedCustomer(f.ta, { name: 'Counter Customer' });
    const reply = await register(
      'a',
      await ticketFor({ phone, source: 'counter', customerId: customer }),
    );
    expect(reply.status, reply.text).toBe(204);
    const account = (await accountsOfPhone(f.ta, phone))[0]!;
    expect(account.customer_id).toBe(customer);
    expect(await identitiesOf(f.ta, customer)).toEqual([
      { kind: 'phone', value: e164Of(phone), channel_account_id: null },
    ]);
    expect((await auditsOf(f.ta, 'portal.registered', account.id))[0]!.after).toMatchObject({
      via: 'counter',
      source: 'counter',
    });
  });

  it('refuses a counter phone owned by another profile and writes no account', async () => {
    const phone = freshPhone();
    const owner = await seedCustomer(f.ta, { phone });
    const customer = await seedCustomer(f.ta);
    const ticket = await ticketFor({ phone, source: 'counter', customerId: customer });
    const reply = await register('a', ticket);
    expect(reply.status, reply.text).toBe(409);
    expect(problem(reply).code).toBe('PORTAL_REGISTER_UNAVAILABLE');
    expect(await accountsOfPhone(f.ta, phone)).toHaveLength(0);
    expect((await ticketState(f.ta, ticket)).consumed_at).toBeNull();
    expect(await identitiesOf(f.ta, customer)).toHaveLength(0);
    expect((await conflictsOf(f.ta, owner)).length).toBeGreaterThanOrEqual(1);
  });

  it('A11: a phone changed in the CRM does not move the account; the new number can register on the same customer', async () => {
    const [phone1, phone2] = [freshPhone(), freshPhone()];
    const customer = await seedCustomer(f.ta, { name: 'A11 Customer' });
    const first = await register(
      'a',
      await ticketFor({ phone: phone1, source: 'counter', customerId: customer }),
    );
    expect(first.status, first.text).toBe(204);
    const cookie = tokenOf(first);
    const identity = (await identitiesOf(f.ta, customer)).find((i) => i.kind === 'phone')!;
    const identityId = (
      await rowsOf<{ id: string }>(
        f.ta,
        sql`SELECT id FROM customer_identities
          WHERE customer_id = ${customer}::uuid AND kind = 'phone' AND value = ${identity.value}`,
      )
    )[0]!.id;
    const changed = await f.call('owner', 'PUT', `/customers/${customer}/phones/${identityId}`, {
      phone: phone2,
    });
    expect(changed.status, changed.text).toBe(200);
    expect((await me(cookie)).status).toBe(200);
    expect((await login(phone1, PASS)).status).toBe(204);
    expect((await login(phone2, PASS)).status).toBe(401);
    expect((await accountsOfPhone(f.ta, phone1))[0]!.customer_id).toBe(customer);

    const second = await register(
      'a',
      await ticketFor({ phone: phone2, source: 'counter', customerId: customer }),
    );
    expect(second.status, second.text).toBe(204);
    expect(await accountsOfCustomer(f.ta, customer)).toHaveLength(2);
  });
});

describe('auth/register: conflicts', () => {
  type Setup = { phone: string; uid: string | null; g: string | null; owner: string };
  const cases: [string, () => Promise<Setup>, string, boolean][] = [
    [
      'the phone and the UID belong to two profiles',
      async () => {
        const [phone, u] = [freshPhone(), uid()];
        const owner = await seedCustomer(f.ta, { phone });
        await seedCustomer(f.ta, { uids: [{ accountId: f.acctOk, uid: u }] });
        return { phone, uid: u, g: null, owner };
      },
      'owners_differ',
      true,
    ],
    [
      'the phone owner has another UID on the sender account',
      async () => {
        const phone = freshPhone();
        const owner = await seedCustomer(f.ta, {
          phone,
          uids: [{ accountId: f.acctOk, uid: uid() }],
        });
        return { phone, uid: uid(), g: null, owner };
      },
      'uid_other',
      false,
    ],
    [
      'the phone owner has another globalId',
      async () => {
        const phone = freshPhone();
        const owner = await seedCustomer(f.ta, {
          phone,
          g: { value: gid(), accountId: f.acctOk },
        });
        return { phone, uid: uid(), g: gid(), owner };
      },
      'global_id_other',
      false,
    ],
  ];

  it('answers every conflict with one neutral 409, leaves the ticket usable and records the conflict', async () => {
    const bodies = new Set<string>();
    for (const [label, setup, reason, conflictRow] of cases) {
      const { phone, uid: u, g, owner } = await setup();
      const before = await identitiesOf(f.ta, owner);
      const count = await customerCount(f.ta);
      const ticket = await ticketFor({ phone, uid: u, g });
      const codeId = (await ticketState(f.ta, ticket)).code_id;
      for (const attempt of [1, 2]) {
        const reply = await register('a', ticket);
        expect(reply.status, `${label} #${attempt}: ${reply.text}`).toBe(409);
        expect(problem(reply).code).toBe('PORTAL_REGISTER_UNAVAILABLE');
        expect(cookieOf(reply)).toBeUndefined();
        bodies.add(bodyOf(reply));
        const audits = await auditsOf(f.ta, 'portal.register_conflict', codeId);
        expect(audits.length, label).toBe(attempt);
        for (const audit of audits) expect(audit.after).toEqual({ reason, source: 'remote' });
      }
      expect(await accountsOfPhone(f.ta, phone)).toHaveLength(0);
      expect((await ticketState(f.ta, ticket)).consumed_at).toBeNull();
      expect((await ticketState(f.ta, ticket)).invalidated_at).toBeNull();
      expect(await identitiesOf(f.ta, owner)).toEqual(before);
      expect(await customerCount(f.ta)).toBe(count);
      const conflicts = (await conflictsOf(f.ta, owner)).length;
      if (conflictRow) expect(conflicts, label).toBeGreaterThanOrEqual(1);
      else expect(conflicts, label).toBe(0);
    }
    expect(bodies.size).toBe(1);
  });

  it('records the reason and source in the conflict audit and nothing else', async () => {
    const { phone, uid: u, g } = await cases[0]![1]();
    const ticket = await ticketFor({ phone, uid: u, g });
    await register('a', ticket);
    const codeId = (await ticketState(f.ta, ticket)).code_id;
    const [audit] = await auditsOf(f.ta, 'portal.register_conflict', codeId);
    expect(audit!.after).toEqual({ reason: 'owners_differ', source: 'remote' });
  });
});

describe('auth/register: terms', () => {
  it('refuses another termsVersion and keeps the ticket usable once fixed', async () => {
    const phone = freshPhone();
    const ticket = await ticketFor({ phone });
    const refused = await register('a', ticket, { termsVersion: 'terms-2020-01' });
    expect(refused.status, refused.text).toBe(409);
    expect(problem(refused).code).toBe('PORTAL_TERMS_OUTDATED');
    expect(cookieOf(refused)).toBeUndefined();
    expect(await accountsOfPhone(f.ta, phone)).toHaveLength(0);
    expect(await customersOfPhone(f.ta, phone)).toHaveLength(0);
    expect((await ticketState(f.ta, ticket)).consumed_at).toBeNull();
    expect((await register('a', ticket)).status).toBe(204);
  });

  it('refuses while the tenant has no terms version, then registers once it is set', async () => {
    const phone = freshPhone();
    const ticket = await ticketFor({ phone, host: 'b' });
    await putSettings('ownerB', { termsVersion: null });
    try {
      const refused = await register('b', ticket);
      expect(refused.status, refused.text).toBe(409);
      expect(problem(refused).code).toBe('PORTAL_TERMS_OUTDATED');
      expect((await ticketState(f.tb, ticket)).consumed_at).toBeNull();
    } finally {
      await putSettings('ownerB', { termsVersion: TERMS });
    }
    const ok = await register('b', ticket);
    expect(ok.status, ok.text).toBe(204);
    expect((await accountsOfPhone(f.tb, phone))[0]!.terms_version).toBe(TERMS);
  });
});

describe('auth/register: unusable tickets and bad bodies', () => {
  it('refuses unknown, reused, expired, reset, foreign-tenant and superseded tickets alike', async () => {
    const used = await ticketFor({ phone: freshPhone() });
    expect((await register('a', used)).status).toBe(204);

    const soonCustomer = await seedCustomer(f.ta);
    const soon = await shortTicket(freshPhone(), soonCustomer);
    await sleep(1200);

    const existingPhone = freshPhone();
    const existing = await seedAccount(crypto, f.ta, { phone: existingPhone, password: OLD });
    const resetTicket = await resetTicketOf(existingPhone, existing.accountId);

    const foreign = await ticketFor({ phone: freshPhone(), host: 'b' });

    const samePhone = freshPhone();
    const older = await ticketFor({ phone: samePhone });
    const newer = await ticketFor({ phone: samePhone });
    expect((await register('a', newer)).status).toBe(204);

    const replies = [
      await register('a', randomBytes(32).toString('base64url')),
      await register('a', used),
      await register('a', soon),
      await register('a', resetTicket),
      await register('a', foreign),
      await register('a', older),
    ];
    for (const reply of replies) {
      expect(reply.status, reply.text).toBe(400);
      expect(problem(reply).code).toBe('PORTAL_PROOF_INVALID');
      expect(cookieOf(reply)).toBeUndefined();
    }
    expect(new Set(replies.map(bodyOf)).size).toBe(1);
    expect((await ticketState(f.tb, foreign)).consumed_at).toBeNull();
    expect((await ticketState(f.ta, resetTicket)).consumed_at).toBeNull();
  }, 30_000);

  it('refuses a malformed body as BAD_REQUEST and writes nothing', async () => {
    const phone = freshPhone();
    const ticket = await ticketFor({ phone });
    const count = await customerCount(f.ta);
    const bad: Record<string, unknown>[] = [
      { acceptTerms: false },
      { customerId: uuidv7() },
      { phone },
      { password: 'abc12' },
      { fullName: '' },
      { fullName: '   ' },
      { fullName: 'a'.repeat(201) },
      { ticket: 'short' },
      { termsVersion: '' },
    ];
    for (const over of bad) {
      const reply = await register('a', ticket, over);
      expect(reply.status, JSON.stringify(over)).toBe(400);
      expect(problem(reply).code).toBe('BAD_REQUEST');
    }
    const empty = await call('a', 'POST', '/portal/auth/register', { body: {} });
    expect(problem(empty).code).toBe('BAD_REQUEST');
    expect(await customerCount(f.ta)).toBe(count);
    expect(await accountsOfPhone(f.ta, phone)).toHaveLength(0);
    expect((await ticketState(f.ta, ticket)).consumed_at).toBeNull();
    expect((await register('a', ticket)).status).toBe(204);
  });

  it('answers a phone that already has an account with 409 and leaves the ticket live', async () => {
    const phone = freshPhone();
    const existing = await seedAccount(crypto, f.ta, { phone, password: OLD });
    const count = await customerCount(f.ta);
    const ticket = await ticketFor({ phone });
    const reply = await register('a', ticket);
    expect(reply.status, reply.text).toBe(409);
    expect(problem(reply).code).toBe('PORTAL_ACCOUNT_EXISTS');
    expect(cookieOf(reply)).toBeUndefined();
    expect((await ticketState(f.ta, ticket)).consumed_at).toBeNull();
    expect(await sessionsOf(f.ta, existing.accountId)).toHaveLength(0);
    expect(await accountsOfPhone(f.ta, phone)).toHaveLength(1);
    expect(await customerCount(f.ta)).toBe(count);
    expect((await login(phone, OLD)).status).toBe(204);
  });
});

describe('auth/register: concurrency', () => {
  it('answers ACCOUNT_EXISTS when another register of the phone commits while this one hashes', async () => {
    const phone = freshPhone();
    const [t1, t2] = [await ticketFor({ phone }), await ticketFor({ phone })];
    const passwords = app.select(PortalModule).get(PasswordService, { strict: true });
    const hash = passwords.hash.bind(passwords);
    let winner: Reply | undefined;
    const spy = vi.spyOn(passwords, 'hash').mockImplementationOnce(async (password) => {
      winner = await register('a', t1); // nested call uses the real hash (mockImplementationOnce)
      return hash(password);
    });
    try {
      const loser = await register('a', t2);
      expect(winner?.status).toBe(204);
      expect(loser.status, loser.text).toBe(409);
      expect(problem(loser).code).toBe('PORTAL_ACCOUNT_EXISTS');
      expect(cookieOf(loser)).toBeUndefined();
      expect(await accountsOfPhone(f.ta, phone)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it('lets one of two registers of the same phone (two tickets) win; the other is ACCOUNT_EXISTS', async () => {
    const phone = freshPhone();
    const [t1, t2] = [await ticketFor({ phone }), await ticketFor({ phone })];
    const replies = await Promise.all([register('a', t1), register('a', t2)]);
    expect(replies.map((r) => r.status).sort()).toEqual([204, 409]);
    const loser = replies.find((r) => r.status === 409)!;
    expect(problem(loser).code).toBe('PORTAL_ACCOUNT_EXISTS');
    expect(await accountsOfPhone(f.ta, phone)).toHaveLength(1);
    expect(await customersOfPhone(f.ta, phone)).toHaveLength(1);
  }, 30_000);

  it('lets one of two registers with the same ticket win and never answers 500', async () => {
    const phone = freshPhone();
    const ticket = await ticketFor({ phone });
    const replies = await Promise.all([register('a', ticket), register('a', ticket)]);
    expect(replies.map((r) => r.status).sort()).toEqual(
      replies.some((r) => r.status === 409) ? [204, 409] : [204, 400],
    );
    const loser = replies.find((r) => r.status !== 204)!;
    expect(['PORTAL_ACCOUNT_EXISTS', 'PORTAL_PROOF_INVALID']).toContain(problem(loser).code);
    expect(await accountsOfPhone(f.ta, phone)).toHaveLength(1);
    expect(await customersOfPhone(f.ta, phone)).toHaveLength(1);
  }, 30_000);

  describe('against message ingest on the same UID', () => {
    const ingest = (u: string, hold: number) =>
      withTenant(f.ta, async (tx) => {
        const locked = await lockAccount(tx, f.acctOk, 'event');
        const id = await findOrCreateCustomer(tx, locked, u, 'Message');
        await sleep(hold);
        return id;
      });
    it('ingest first, register second', async () => {
      const [phone, u] = [freshPhone(), uid()];
      const ticket = await ticketFor({ phone, uid: u, g: null });
      const [fromIngest, reply] = await Promise.all([
        ingest(u, 1500),
        sleep(50).then(() => register('a', ticket)),
      ]);
      expect(reply.status, reply.text).toBe(204);
      expect(await owners(f.ta, f.acctOk, u)).toEqual([{ customer_id: fromIngest }]);
      expect((await accountsOfPhone(f.ta, phone))[0]!.customer_id).toBe(fromIngest);
    }, 30_000);
    it('register first, ingest second', async () => {
      const [phone, u] = [freshPhone(), uid()];
      const ticket = await ticketFor({ phone, uid: u, g: null });
      const [reply, fromIngest] = await Promise.all([
        register('a', ticket),
        sleep(150).then(() => ingest(u, 0)),
      ]);
      expect(reply.status, reply.text).toBe(204);
      const found = await owners(f.ta, f.acctOk, u);
      expect(found).toEqual([{ customer_id: fromIngest }]);
      expect((await accountsOfPhone(f.ta, phone))[0]!.customer_id).toBe(fromIngest);
    }, 30_000);
  });
});

describe('auth/register: no private data leaves', () => {
  it('keeps phone, UID, globalId, ticket, password and name out of logs, audit, outbox, conflicts and responses', async () => {
    const phone = freshPhone();
    const [u, g, name] = [uid(), gid(), `Leak Probe ${uuidv7().replaceAll('-', '')}`];
    const ticket = await ticketFor({ phone, uid: u, g });
    const reply = await register('a', ticket, { fullName: name });
    expect(reply.status, reply.text).toBe(204);
    const account = (await accountsOfPhone(f.ta, phone))[0]!;
    const hash = (
      await rowsOf<{ password_hash: string }>(
        f.ta,
        sql`SELECT password_hash FROM customer_credentials
          WHERE customer_account_id = ${account.id}::uuid`,
      )
    )[0]!.password_hash;

    const conflictPhone = freshPhone();
    const [cu, cg] = [uid(), gid()];
    const owner = await seedCustomer(f.ta, { phone: conflictPhone });
    await seedCustomer(f.ta, { uids: [{ accountId: f.acctOk, uid: cu }] });
    const conflictTicket = await ticketFor({ phone: conflictPhone, uid: cu, g: cg });
    const conflict = await register('a', conflictTicket, { fullName: name });
    expect(conflict.status).toBe(409);
    const exists = await register('a', await ticketFor({ phone }), { fullName: name });
    expect(exists.status).toBe(409);

    const secrets = [
      phone,
      e164Of(phone).slice(1),
      conflictPhone,
      e164Of(conflictPhone).slice(1),
      u,
      g,
      cu,
      cg,
      ticket,
      conflictTicket,
      PASS,
      hash,
      name,
    ];
    const stored = [
      ...(await rowsOf<{ t: string }>(f.ta, sql`SELECT audit_logs::text AS t FROM audit_logs`)),
      ...(await rowsOf<{ t: string }>(
        f.ta,
        sql`SELECT outbox_events::text AS t FROM outbox_events`,
      )),
      ...(await conflictsOf(f.ta, owner)).map((c) => ({ t: c.text })),
    ].map((row) => row.t);
    const surfaces = [
      logs.join('\n'),
      ...[reply, conflict, exists].map((r) => `${r.text}\n${JSON.stringify(r.headers)}`),
      ...stored,
    ];
    for (const surface of surfaces)
      for (const secret of secrets) expect(surface).not.toContain(secret);
  });
});

describe('auth/register: limits and availability', () => {
  it('limits registers per IP: the 21st is a 429 with Retry-After', async () => {
    const ip = '198.51.100.7';
    for (let i = 0; i < 20; i++)
      expect((await register('a', randomBytes(32).toString('base64url'), {}, ip)).status).toBe(400);
    const refused = await register('a', randomBytes(32).toString('base64url'), {}, ip);
    expect(refused.status).toBe(429);
    expect(problem(refused).code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('does not let junk tickets from many IPs drain the tenant limit for a real register', async () => {
    for (let i = 0; i < 65; i++) {
      const junk = await register('a', randomBytes(32).toString('base64url'), {}, freshIp());
      expect(junk.status).toBe(400);
      expect(problem(junk).code).toBe('PORTAL_PROOF_INVALID');
    }
    const ticket = await ticketFor({ phone: freshPhone() });
    expect((await register('a', ticket, {}, freshIp())).status).toBe(204);
  });

  it('is a 404 PORTAL_UNAVAILABLE when the portal is off or not in the plan', async () => {
    const ticket = randomBytes(32).toString('base64url');
    const noPlan = await register('c', ticket);
    expect(noPlan.status, noPlan.text).toBe(404);
    expect(problem(noPlan).code).toBe('PORTAL_UNAVAILABLE');
    const phone = freshPhone();
    const real = await ticketFor({ phone, host: 'b' });
    await putSettings('ownerB', { enabled: false });
    try {
      const off = await register('b', real);
      expect(off.status, off.text).toBe(404);
      expect(problem(off).code).toBe('PORTAL_UNAVAILABLE');
      expect(await accountsOfPhone(f.tb, phone)).toHaveLength(0);
    } finally {
      await putSettings('ownerB', { enabled: true });
    }
  });
});

// Last on purpose: closing a second Nest app closes the shared spa_app pool.
describe('auth/register while Redis is down', () => {
  it('is a 503', async () => {
    const proxy = await startRedisFaultProxy();
    const broken = await start({ redis: { ...config.redis, host: '127.0.0.1', port: proxy.port } });
    try {
      const outage = proxy.outage(3000);
      await sleep(200);
      const reply = await call('a', 'POST', '/portal/auth/register', {
        at: broken.port,
        body: registerBody(randomBytes(32).toString('base64url')),
      });
      await outage;
      expect(reply.status, reply.text).toBe(503);
      expect(problem(reply).code).toBe('RATE_LIMIT_UNAVAILABLE');
    } finally {
      await broken.server.close();
      await proxy.close();
    }
  });
});
