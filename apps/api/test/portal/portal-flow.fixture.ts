// S11-08a: shared helpers of the customer-portal flow suites over real HTTP + database (CLAUDE.md
// invariants 1, 7, 8; ADR 0003 M13, M17). Tickets come from issueCode + the real /auth/verify.
// Synthetic phones, UIDs, globalIds, codes and passwords only; none may reach a log, audit, outbox
// or conflict row, a response, or an assertion message.
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { normalizePhone, PORTAL_SESSION_COOKIE } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../../src/app.module.js';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import {
  customerProofKey,
  digestSecretToken,
} from '../../src/modules/portal/auth/customer-proof-crypto.js';
import { issueCode } from '../../src/modules/portal/auth/customer-proof.repository.js';
import type { ApiCallConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { config } from '../support/session-http.js';
import type { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
export type PortalHost = 'a' | 'b' | 'c';

export const HOST: Record<PortalHost, string> = {
  a: 'flow-a.spa.localhost',
  b: 'flow-b.spa.localhost',
  c: 'flow-c.spa.localhost',
};
export const KEY = customerProofKey(config.auth!.jwtSecret);
export const NAME = 'Nguyen Thi Flow';
export const PASS = 'Register-pass-7x';
export const OLD = 'Correct-horse-9';
export const TERMS = 'terms-2026-12';

let activeWorld: World;
let port = 0;
let ipSeq = 0;
let phoneSeq = 0;
let codeSeq = 0;
let crypto: CryptoService;

const freshIp = () => `203.0.113.${(ipSeq++ % 250) + 1}`;
export const freshPhone = () => `0937${String(phoneSeq++).padStart(6, '0')}`;
const e164Of = (national: string) => normalizePhone(national)!;
export const uid = () => `synthetic-uid-${uuidv7().replaceAll('-', '')}`;
export const gid = () => `synthetic-gid-${uuidv7().replaceAll('-', '')}`;
const tenantOf = (host: PortalHost) =>
  ({ a: activeWorld.ta, b: activeWorld.tb, c: activeWorld.tc })[host];
const actorOf = (host: PortalHost) =>
  host === 'a'
    ? activeWorld.actors.owner
    : host === 'b'
      ? activeWorld.actors.ownerB
      : activeWorld.actors.ownerC;
const senderOf = (host: PortalHost) => (host === 'a' ? activeWorld.acctOk : activeWorld.acctB);

export async function startPortalApp(
  world: World,
  opts: { logs?: string[]; calls?: ApiCallConfig } = {},
) {
  activeWorld = world;
  const hosts = { [HOST.a]: world.ta, [HOST.b]: world.tb, [HOST.c]: world.tc } as Record<
    string,
    string
  >;
  const logger =
    opts.logs === undefined
      ? createLogger('silent')
      : createLogger('debug', {
          write: (line) => {
            opts.logs!.push(String(line));
          },
        });
  const appConfig = {
    ...config,
    trustProxy: ['loopback'],
    ...(opts.calls === undefined ? {} : { calls: opts.calls }),
  };
  const server = await createApp(appConfig, logger, [], {
    tenantResolver: {
      resolve: async (req) => hosts[(req.headers.host ?? '').split(':')[0]!] ?? world.ta,
    },
  });
  await server.listen(0, '127.0.0.1');
  port = (server.getHttpServer().address() as AddressInfo).port;
  crypto = world.app.get(CryptoService, { strict: false });
  return { server, port, hosts, call };
}

export const call = (
  host: PortalHost,
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; ip?: string } = {},
): Promise<Reply> =>
  send(port, method, `${HOST[host]}:${port}`, path, {
    headers: {
      'x-forwarded-for': opts.ip ?? freshIp(),
      ...(opts.cookie === undefined ? {} : { cookie: `${PORTAL_SESSION_COOKIE}=${opts.cookie}` }),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });

export const verify = (
  host: PortalHost,
  phone: string,
  code: string,
  purpose = 'register',
  ip?: string,
) =>
  call(host, 'POST', '/portal/auth/verify', {
    body: { phone, purpose, code },
    ...(ip ? { ip } : {}),
  });

export const register = (
  host: PortalHost,
  ticket: string,
  over: Record<string, unknown> = {},
  ip?: string,
) =>
  call(host, 'POST', '/portal/auth/register', {
    body: {
      ticket,
      fullName: NAME,
      password: PASS,
      termsVersion: TERMS,
      acceptTerms: true,
      ...over,
    },
    ...(ip ? { ip } : {}),
  });

export const reset = (host: PortalHost, ticket: string, password: string, ip?: string) =>
  call(host, 'POST', '/portal/auth/reset', {
    body: { ticket, password },
    ...(ip ? { ip } : {}),
  });

export const login = (phone: string, password: string, host: PortalHost = 'a', ip?: string) =>
  call(host, 'POST', '/portal/auth/login', {
    body: { phone, password },
    ...(ip ? { ip } : {}),
  });

export const me = (cookie: string, host: PortalHost = 'a') =>
  call(host, 'GET', '/portal/me', { cookie });

export const logout = (cookie: string | undefined, host: PortalHost = 'a') =>
  call(host, 'POST', '/portal/auth/logout', {
    ...(cookie === undefined ? {} : { cookie }),
  });

export const problem = (reply: Reply) => JSON.parse(reply.text) as { code: string };
export const bodyOf = (reply: Reply) => reply.text.replace(/"requestId":"[^"]*"/, '');
export const cookieOf = (reply: Reply) =>
  ([] as string[])
    .concat(reply.headers['set-cookie'] ?? [])
    .find((line) => line.startsWith(`${PORTAL_SESSION_COOKIE}=`));
export const tokenOf = (reply: Reply) => cookieOf(reply)!.split(';')[0]!.split('=')[1]!;

export const rowsOf = <T extends Record<string, unknown>>(tenantId: string, query: SQL) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);

interface CodeSpec {
  phone: string;
  host?: PortalHost;
  purpose?: 'register' | 'reset';
  source?: 'remote' | 'counter';
  uid?: string | null;
  g?: string | null;
  customerId?: string;
  customerAccountId?: string;
  code?: string;
}

/** Stores a live code and returns the raw value and id without exchanging it. */
export async function issueCodeRow(spec: CodeSpec): Promise<{ code: string; codeId: string }> {
  const host = spec.host ?? 'a';
  const tenantId = tenantOf(host);
  const purpose = spec.purpose ?? 'register';
  const source = spec.source ?? 'remote';
  const code = spec.code ?? String(100000 + (codeSeq++ % 899999));
  const counter = source === 'counter';
  const remote = counter
    ? {}
    : {
        senderChannelAccountId: senderOf(host),
        ...(spec.uid === null ? {} : { lookupUid: spec.uid ?? uid() }),
        ...(spec.g === null
          ? {}
          : spec.g !== undefined
            ? { lookupGlobalId: spec.g }
            : purpose === 'register'
              ? { lookupGlobalId: gid() }
              : {}),
      };
  const codeId = await withTenant(tenantId, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId,
      phoneE164: new Sensitive(e164Of(spec.phone)),
      purpose,
      source,
      code,
      ...(counter
        ? {
            issuedBy: actorOf(host).userId,
            ...(spec.customerId === undefined ? {} : { customerId: spec.customerId }),
          }
        : remote),
      ...(spec.customerAccountId === undefined
        ? {}
        : { customerAccountId: spec.customerAccountId }),
    }),
  );
  return { code, codeId };
}

interface ProofSpec {
  phone: string;
  host?: PortalHost;
  source?: 'remote' | 'counter';
  uid?: string | null;
  g?: string | null;
  customerId?: string;
}

/** A real register ticket: a code issued for the spec and exchanged through /auth/verify. */
export async function ticketFor(spec: ProofSpec): Promise<string> {
  const host = spec.host ?? 'a';
  const { code } = await issueCodeRow({ ...spec, host, purpose: 'register' });
  const reply = await verify(host, spec.phone, code, 'register');
  if (reply.status !== 200) throw new Error(`ticketFor verify failed: ${reply.status}`);
  return (JSON.parse(reply.text) as { ticket: string }).ticket;
}

/** A real reset ticket of an existing account, through the real /auth/verify. */
export async function resetTicketOf(
  phone: string,
  accountId: string,
  host: PortalHost = 'a',
): Promise<string> {
  const { code } = await issueCodeRow({
    phone,
    host,
    purpose: 'reset',
    source: 'remote',
    customerAccountId: accountId,
  });
  const reply = await verify(host, phone, code, 'reset');
  if (reply.status !== 200) throw new Error(`resetTicketOf verify failed: ${reply.status}`);
  return (JSON.parse(reply.text) as { ticket: string }).ticket;
}

/** A register ticket of a counter code that expires in one second (inserted directly). */
export async function shortTicket(
  phone: string,
  customerId: string,
  host: PortalHost = 'a',
): Promise<string> {
  const tenantId = tenantOf(host);
  const code = String(100000 + (codeSeq++ % 899999));
  const codeId = await withTenant(tenantId, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId,
      phoneE164: new Sensitive(e164Of(phone)),
      purpose: 'register',
      source: 'counter',
      code,
      issuedBy: actorOf(host).userId,
      customerId,
    }),
  );
  const token = randomBytes(32).toString('base64url');
  await withTenant(tenantId, async (tx) => {
    const bidx = await phoneBlindIndex(crypto, tx, tenantId, e164Of(phone));
    await tx.execute(sql`UPDATE customer_verification_codes SET consumed_at = now()
      WHERE id = ${codeId}::uuid`);
    await tx.execute(sql`INSERT INTO customer_verification_tickets
      (id, tenant_id, verification_code_id, purpose, phone_bidx, token_digest, expires_at)
      VALUES (${uuidv7()}::uuid, ${tenantId}::uuid, ${codeId}::uuid, 'register', ${bidx},
        ${digestSecretToken(token)}, now() + interval '1 second')`);
  });
  return token;
}
