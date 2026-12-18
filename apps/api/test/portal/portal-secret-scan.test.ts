// S11-08b: whole-chain secret scan of the customer account flow over real HTTP, Postgres and Redis
// (CLAUDE.md invariants 1, 5, 7, 8). One chain (start → verify → register → me → logout → login →
// start(reset) → verify → reset → login) with a test-side gateway on Redis and a fake Zalo lookup.
// Then the log sink, every HTTP reply, the auth tables and the Redis delivery are scanned for the
// codes, uid, globalId, tickets, passwords, cookies, phone and hashes. Synthetic values only.
import {
  normalizePhone,
  PORTAL_SESSION_COOKIE,
  portalSettingsBodySchema,
  portalSettingsViewSchema,
  sendResultSchema,
  zaloVerifyBinding,
  zaloVerifyClaimKey,
  zaloVerifyCommandKey,
  zaloVerifyPayloadSchema,
  zaloVerifyReplyKey,
  zaloVerifyRequestSchema,
} from '@spamkt/shared';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PORTAL_AUTH_START_DISPATCHER,
  type PortalAuthStartDispatcher,
} from '../../src/modules/portal/auth/auth-start-dispatcher.js';
import { deliverCode } from '../../src/modules/portal/auth/code-delivery.client.js';
import { RemoteCodeDispatcher } from '../../src/modules/portal/auth/remote-code-dispatcher.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { Reply } from '../support/http.js';
import { assertNoSecrets, phoneVariants } from '../support/secret-scan.js';
import { config } from '../support/session-http.js';
import {
  call,
  cookieOf,
  freshPhone,
  gid,
  KEY,
  login,
  logout,
  me,
  PASS,
  register,
  reset,
  rowsOf,
  startPortalApp,
  TERMS,
  tokenOf,
  uid,
  verify,
} from './portal-flow.fixture.js';
import { portalWorld } from './portal.fixture.js';

const PASS2 = 'Second-pass-4z';
const TABLES = [
  'audit_logs',
  'outbox_events',
  'customer_verification_codes',
  'customer_verification_tickets',
  'customer_sessions',
  'customer_credentials',
  'customer_accounts',
] as const;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type World = Awaited<ReturnType<typeof portalWorld>>;
let f: World;
let app: Awaited<ReturnType<typeof startPortalApp>>['server'];
let redis: Redis;
let crypto: CryptoService;
let dispatcher: RemoteCodeDispatcher;
const logs: string[] = [];
const learned = { uid: uid(), globalId: gid() };
const seenCodes: string[] = [];
let lookupCalls = 0;
const redisSurfaces: string[] = [];
let codeSeq = 0;

const counts = (tenantId: string) =>
  rowsOf<Record<string, string>>(
    tenantId,
    sql`SELECT (SELECT count(*) FROM messages) AS messages,
      (SELECT count(*) FROM conversations) AS conversations,
      (SELECT count(*) FROM channel_events_raw) AS raw`,
  ).then((rows) => rows[0]!);

const putSettings = async (actor: 'owner' | 'ownerB', patch: Record<string, unknown>) => {
  const view = portalSettingsViewSchema.parse(JSON.parse((await f.call(actor, 'GET')).text));
  const reply = await f.call(actor, 'PUT', '/portal-settings', {
    ...portalSettingsBodySchema.strip().parse(view.settings),
    enabled: true,
    ...patch,
  });
  expect(reply.status, `portal settings ${actor}`).toBe(200);
};

/** The gateway: takes the pushed command, learns {code, uid}, answers sent, awaits the dispatch. */
async function playGateway(): Promise<string> {
  const cmdKey = zaloVerifyCommandKey(f.acctOk);
  let raw: string | null = null;
  for (let i = 0; i < 250 && raw === null; i++) {
    raw = await redis.rpop(cmdKey);
    if (raw === null) await sleep(20);
  }
  if (raw === null) throw new Error('no delivery command was pushed');
  const request = zaloVerifyRequestSchema.parse(JSON.parse(raw));
  const sealed = Buffer.from(request.sealed, 'base64');
  const payload = await withTenant(f.ta, async (tx) =>
    (await crypto.decrypt(tx, f.ta, zaloVerifyBinding(request.requestId), sealed))
      .reveal()
      .toString('utf8'),
  );
  const parsed = zaloVerifyPayloadSchema.parse(JSON.parse(payload));
  expect(parsed.uid).toBe(learned.uid);
  const result = JSON.stringify(
    sendResultSchema.parse({
      status: 'sent',
      tenantId: request.tenantId,
      channelAccountId: request.channelAccountId,
      externalMessageId: request.requestId,
      externalEventId: null,
      cliMsgId: null,
      sentAt: null,
    }),
  );
  await redis.set(zaloVerifyClaimKey(f.acctOk, request.requestId), 'gateway', 'EX', 60);
  await redis.set(zaloVerifyReplyKey(f.acctOk, request.requestId), result, 'EX', 60);
  redisSurfaces.push(raw, result);
  await dispatcher.beforeApplicationShutdown();
  seenCodes.push(parsed.code);
  return parsed.code;
}

const startAndLearn = async (phone: string, purpose: 'register' | 'reset') => {
  const reply = await call('a', 'POST', '/portal/auth/start', { body: { phone, purpose } });
  expect(reply.status, reply.text).toBe(202);
  return { reply, code: await playGateway() };
};

beforeAll(async () => {
  f = await portalWorld();
  await putSettings('owner', { termsVersion: TERMS, senderChannelAccountId: f.acctOk });
  await putSettings('ownerB', { termsVersion: TERMS, senderChannelAccountId: f.acctB });
  ({ server: app } = await startPortalApp(f, { logs }));
  crypto = f.app.get(CryptoService, { strict: false });
  redis = new Redis(redisOptions(config.redis));
  redis.on('error', () => undefined);
  dispatcher = new RemoteCodeDispatcher({
    crypto,
    key: KEY,
    redis,
    random: () => 100_000 + ((codeSeq++ * 7919 + Date.now()) % 899_999),
    log: createLogger('info', { write: (line: string) => void logs.push(String(line)) }),
    lookup: {
      lookup: async (input) => {
        lookupCalls += 1;
        return { requestId: uuidv7(), result: { ...input, status: 'found', ...learned } };
      },
    },
    deliver: (input) => deliverCode(redis, input, { acceptMs: 3_000, resultMs: 3_000 }),
  });
  const original = app.get<PortalAuthStartDispatcher>(PORTAL_AUTH_START_DISPATCHER, {
    strict: false,
  });
  vi.spyOn(original, 'dispatch').mockImplementation((input) => dispatcher.dispatch(input));
});
afterAll(async () => {
  vi.restoreAllMocks();
  redis?.disconnect();
  await app?.close();
  await f?.close();
});

describe('whole-chain secret scan of the customer account flow', () => {
  it('leaks no code, ticket, password, cookie, phone, uid, globalId or hash on any surface', async () => {
    const national = freshPhone();
    const e164 = normalizePhone(national)!;
    const phone = Object.fromEntries(phoneVariants(e164).map((v, i) => [`phone${i}`, v]));
    const before = await counts(f.ta);
    type Step = { label: string; reply: Reply; allowed: string[] };
    const steps: Step[] = [];
    const step = (label: string, reply: Reply, ...allowed: string[]) => {
      expect(reply.status, `${label}: ${reply.status}`).toBeLessThan(400);
      steps.push({ label, reply, allowed });
      return reply;
    };

    // register half
    const first = await startAndLearn(national, 'register');
    step('start', first.reply);
    const v1 = step('verify', await verify('a', national, first.code), 'ticket1');
    const ticket1 = (JSON.parse(v1.text) as { ticket: string }).ticket;
    const reg = step('register', await register('a', ticket1, { password: PASS }), 'cookie1');
    const cookie1 = tokenOf(reg);
    expect(cookieOf(reg)).toBeDefined();
    step('me', await me(cookie1));
    step('logout', await logout(cookie1));
    const in1 = step('login', await login(national, PASS), 'cookie2');
    const cookie2 = tokenOf(in1);

    // reset half
    const second = await startAndLearn(national, 'reset');
    step('start-reset', second.reply);
    const v2 = step('verify-reset', await verify('a', national, second.code, 'reset'), 'ticket2');
    const ticket2 = (JSON.parse(v2.text) as { ticket: string }).ticket;
    step('reset', await reset('a', ticket2, PASS2));
    const in2 = step('login-new', await login(national, PASS2), 'cookie3');
    const cookie3 = tokenOf(in2);
    expect(PORTAL_SESSION_COOKIE).toBeTruthy();

    const hashes = await rowsOf<{ password_hash: string }>(
      f.ta,
      sql`SELECT password_hash FROM customer_credentials`,
    );
    const hashSecrets = Object.fromEntries(hashes.map((r, i) => [`hash${i}`, r.password_hash]));
    const secrets: Record<string, string> = {
      code1: first.code,
      code2: second.code,
      uid: learned.uid,
      globalId: learned.globalId,
      ticket1,
      ticket2,
      pass1: PASS,
      pass2: PASS2,
      cookie1,
      cookie2,
      cookie3,
      ...phone,
    };
    const allSecrets = { ...secrets, ...hashSecrets };

    // positive control: the harness can fail, and the log sink is not silently empty
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.some((line) => line.includes('portal.code_dispatch'))).toBe(true);
    // S24-01b: the register code was consumed, so the reset reuses its uid: one findUser in total.
    expect(lookupCalls).toBe(1);
    const dispatchLines = logs
      .filter((line) => line.includes('"msg":"portal.code_dispatch"'))
      .map((line) => JSON.parse(line) as { outcome: string; reused: boolean });
    expect(dispatchLines.map((line) => line.reused)).toEqual([false, true]);
    expect(dispatchLines.map((line) => line.outcome)).toEqual(['sent', 'sent']);
    expect(() =>
      assertNoSecrets({ s: logs.join('\n') + first.code }, { code: first.code }),
    ).toThrow();

    // logs and Redis
    assertNoSecrets({ logs: logs.join('\n') }, allSecrets);
    redisSurfaces.forEach((text, i) =>
      assertNoSecrets(
        { [`redis${i}`]: text },
        { code1: first.code, code2: second.code, uid: learned.uid },
      ),
    );

    // HTTP: each reply without the one secret it returns by contract
    for (const { label, reply, allowed } of steps) {
      const scoped = Object.fromEntries(
        Object.entries(allSecrets).filter(([name]) => !allowed.includes(name)),
      );
      assertNoSecrets({ [`http:${label}`]: reply.text + JSON.stringify(reply.headers) }, scoped);
    }

    // database text of the auth tables; the hash itself is skipped in its own table
    for (const table of TABLES) {
      const rows = await rowsOf<{ text: string }>(
        f.ta,
        sql`SELECT ${sql.raw(`"${table}"`)}::text AS text FROM ${sql.raw(`"${table}"`)}`,
      );
      // customer_verification_codes legitimately stores lookup_uid / lookup_global_id (server
      // bindings, S11-02 / ERD §18 / migration 0103; the 'remote' source requires lookup_uid).
      const withoutBindings = Object.fromEntries(
        Object.entries(allSecrets).filter(([name]) => name !== 'uid' && name !== 'globalId'),
      );
      const scope =
        table === 'customer_credentials'
          ? secrets
          : table === 'customer_verification_codes'
            ? withoutBindings
            : allSecrets;
      assertNoSecrets({ [`db:${table}`]: rows.map((r) => r.text).join('\n') }, scope);
    }

    const after = await counts(f.ta);
    expect(after).toEqual(before);
    expect(seenCodes).toEqual([first.code, second.code]);
  });
});
