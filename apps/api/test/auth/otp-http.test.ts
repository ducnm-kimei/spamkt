// Login OTP endpoints (S1-11e) over HTTP on the real createApp, with the Compose Postgres and
// Redis: password login -> otp_required -> verify/resend. The FakeOtpChannel replaces the runtime
// (unavailable) channel on the app's OtpService; the code is readable only through the fake.
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@spamkt/logger';
import {
  accessTokenResponseSchema,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_RESENDS,
  problemSchema,
} from '@spamkt/shared';
import { createApp } from '../../src/app.module.js';
import { userCredentials, users } from '../../src/db/schema/index.js';
import { AUTH_REDIS } from '../../src/modules/auth/auth.module.js';
import { LoginLimiter } from '../../src/modules/auth/login-limiter.js';
import { OtpService } from '../../src/modules/auth/otp.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { FakeOtpChannel } from '../support/fake-otp-channel.js';
import { type Reply, send as sendRaw } from '../support/http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const PASSWORD = 'correct horse battery';
const hosts = new Map<string, string>();
const resolver = {
  resolve: async (req: IncomingMessage) => {
    const tenantId = hosts.get((req.headers.host ?? '').split(':', 1)[0]!);
    if (tenantId === undefined) throw new Error('unknown host in test');
    return tenantId;
  },
};
let app: NestExpressApplication | undefined;
let port = 0;
let logs: string[] = [];
let channel = new FakeOtpChannel();
let hash: string | undefined;

async function start() {
  logs = [];
  channel = new FakeOtpChannel();
  const logger = createLogger('info', { write: (line: string) => void logs.push(line) });
  app = await createApp(config, logger, [], { tenantResolver: resolver });
  // Test seam: the runtime channel is unavailable by design and has no switch; the app's one
  // OtpService (also the login's) gets the fake.
  (app.get(OtpService) as unknown as { deps: { channel: unknown } }).deps.channel = channel;
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}
afterEach(async () => {
  await app?.close();
  app = undefined;
});
afterAll(() => closeDatabase());

/** A fresh tenant with login OTP on and one active user. */
async function spa() {
  hash ??= await new PasswordService().hash(PASSWORD);
  const tenantId = await createTestTenant('Spa otp http');
  const host = `t${tenantId.replaceAll('-', '').slice(-12)}.spa.localhost`;
  hosts.set(host, tenantId);
  const userId = uuidv7();
  const email = `lan-${userId.slice(-8)}@spa.vn`;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`UPDATE tenants SET settings = '{"loginOtp":"on"}'`);
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Lan', email, status: 'active' });
    await tx.insert(userCredentials).values({ tenantId, userId, passwordHash: hash! });
  });
  return { tenantId, host, userId, email };
}

const json = (reply: Reply) => JSON.parse(reply.text) as Record<string, unknown>;
const post = (host: string, path: string, body: unknown) =>
  sendRaw(port, 'POST', `${host}:${port}`, path, { body: JSON.stringify(body) });
const cookies = (reply: Reply) => reply.headers['set-cookie'] ?? [];

async function pending(s: { host: string; email: string }) {
  const reply = await post(s.host, '/auth/login', { identifier: s.email, password: PASSWORD });
  expect(reply.status).toBe(200);
  expect(cookies(reply)).toHaveLength(0);
  return json(reply).challengeId as string;
}
const verify = (host: string, challengeId: string, code: string) =>
  post(host, '/auth/otp/verify', { challengeId, code });
const resend = (host: string, challengeId: string) =>
  post(host, '/auth/otp/resend', { challengeId });
function expectProblem(reply: Reply, status: number, code: string) {
  expect(reply.status).toBe(status);
  expect(problemSchema.parse(json(reply))).toMatchObject({ status, code });
  expect(reply.headers['cache-control']).toBe('no-store');
}
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

describe('POST /auth/otp/verify and /auth/otp/resend', () => {
  it('completes a login: same body and cookie as a password login, session works, replay is invalid', async () => {
    await start();
    const s = await spa();
    const id = await pending(s);
    const code = channel.last!.code;
    const reply = await verify(s.host, id, code);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const body = accessTokenResponseSchema.parse(json(reply));
    const line = cookies(reply).filter((l) => l.startsWith('spa_refresh='));
    expect(line).toHaveLength(1);
    expect(line[0]).toMatch(/HttpOnly/);
    expect(line[0]).toMatch(/SameSite=Strict/);
    expect(line[0]).toMatch(/Path=\/api\/auth/);
    expect(
      (
        await sendRaw(port, 'POST', `${s.host}:${port}`, '/auth/logout', {
          headers: { authorization: `Bearer ${body.accessToken}` },
        })
      ).status,
    ).toBe(204);
    expectProblem(await verify(s.host, id, code), 401, 'OTP_INVALID');
  });

  it('cancels the challenge after five wrong codes, even for the right one', async () => {
    await start();
    const s = await spa();
    const id = await pending(s);
    const code = channel.last!.code;
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) {
      expectProblem(await verify(s.host, id, wrong(code)), 401, 'OTP_INVALID');
    }
    const late = await verify(s.host, id, code);
    expectProblem(late, 401, 'OTP_INVALID');
    expect(cookies(late)).toHaveLength(0);
    expectProblem(await resend(s.host, id), 401, 'OTP_INVALID');
  });

  it('answers a foreign tenant host, an unknown id and a bad body without touching the challenge', async () => {
    await start();
    const a = await spa();
    const b = await spa();
    const id = await pending(a);
    const code = channel.last!.code;
    expectProblem(await verify(b.host, id, code), 401, 'OTP_INVALID');
    expectProblem(await resend(b.host, id), 401, 'OTP_INVALID');
    expectProblem(await verify(a.host, uuidv7(), code), 401, 'OTP_INVALID');
    expectProblem(await post(a.host, '/auth/otp/verify', { challengeId: id }), 400, 'BAD_REQUEST');
    expectProblem(
      await post(a.host, '/auth/otp/verify', { challengeId: id, code, userId: a.userId }),
      400,
      'BAD_REQUEST',
    );
    expectProblem(
      await post(a.host, '/auth/otp/resend', { challengeId: id, x: 1 }),
      400,
      'BAD_REQUEST',
    );
    // Untouched: the right tenant still completes with the right code.
    expect((await verify(a.host, id, code)).status).toBe(200);
  });

  it('refuses a cross-site request before any work', async () => {
    await start();
    const s = await spa();
    const reply = await sendRaw(port, 'POST', `${s.host}:${port}`, '/auth/otp/verify', {
      body: JSON.stringify({ challengeId: uuidv7(), code: '123456' }),
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    });
    expect(reply.status).toBe(403);
  });

  it('resend rotates the code: the old one dies, the new one works', async () => {
    await start();
    const s = await spa();
    const id = await pending(s);
    const r = await resend(s.host, id);
    expect(r.status).toBe(204);
    expect(r.headers['cache-control']).toBe('no-store');
    const second = channel.last!.code;
    // Two deliveries (login, resend). That the old code dies is asserted at service level, where
    // a rotation can be checked without depending on two random codes differing.
    expect(channel.deliveries).toHaveLength(2);
    expectProblem(await verify(s.host, id, wrong(second)), 401, 'OTP_INVALID');
    expect((await verify(s.host, id, second)).status).toBe(200);
  });

  it('the per-user resend window (shared with the login send) fires before the challenge cap', async () => {
    await start();
    const s = await spa();
    const id = await pending(s); // charges 1 of OTP_MAX_RESENDS (3) in the per-user window
    expect((await resend(s.host, id)).status).toBe(204);
    expect((await resend(s.host, id)).status).toBe(204);
    const limited = await resend(s.host, id); // 4th code for this user in the window
    expectProblem(limited, 429, 'AUTH_TOO_MANY_ATTEMPTS');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(channel.deliveries).toHaveLength(3); // login + 2 resends; nothing sent for the 429
  });

  it('with a wider user window the challenge cap answers 429 OTP_RESEND_LIMIT on the 4th resend', async () => {
    await start();
    // Test seam (as the channel): OTP_RESEND_LIMIT can never fire with the runtime window, which
    // equals the cap and already holds the login's own send.
    const svc = app!.get(OtpService) as unknown as { deps: { resendLimiter: unknown } };
    svc.deps.resendLimiter = new LoginLimiter(
      app!.get(AUTH_REDIS),
      { ...config.auth!, ipLimit: { maxFailures: 50, windowSeconds: 900 } },
      'otp_resend',
    );
    const s = await spa();
    const id = await pending(s);
    for (let i = 0; i < OTP_MAX_RESENDS; i++) {
      expect((await resend(s.host, id)).status).toBe(204);
    }
    const before = channel.deliveries.length;
    const capped = await resend(s.host, id);
    expectProblem(capped, 429, 'OTP_RESEND_LIMIT');
    expect(capped.headers['retry-after']).toBeUndefined();
    expect(channel.deliveries).toHaveLength(before);
  });

  it('an unavailable channel on resend is 503 every time and never spends the IP window', async () => {
    await start();
    const s = await spa();
    const id = await pending(s);
    (app!.get(OtpService) as unknown as { deps: { channel: unknown } }).deps.channel = {
      key: 'off',
      available: false,
      deliver: () => Promise.reject(new Error('unused')),
    };
    for (let i = 0; i < config.auth!.ipLimit.maxFailures + 2; i++) {
      expectProblem(await resend(s.host, id), 503, 'OTP_CHANNEL_UNAVAILABLE');
    }
  });

  it('maps a channel failure on resend to 503 OTP_CHANNEL_UNAVAILABLE with Retry-After', async () => {
    await start();
    const s = await spa();
    const id = await pending(s);
    channel.failWith = new Error('smtp down');
    const reply = await resend(s.host, id);
    expectProblem(reply, 503, 'OTP_CHANNEL_UNAVAILABLE');
    expect(Number(reply.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('leaves no code, challenge id or token in logs or audit rows', async () => {
    await start();
    const s = await spa();
    const id = await pending(s);
    await resend(s.host, id);
    const code = channel.last!.code;
    await verify(s.host, id, wrong(code));
    const ok = await verify(s.host, id, code);
    const token = accessTokenResponseSchema.parse(json(ok)).accessToken;
    const rows = await withTenant(s.tenantId, async (tx) => {
      const { rows } = await tx.execute(sql`SELECT action, after, object_id FROM audit_logs`);
      return JSON.stringify(rows);
    });
    const dump = `${rows}\n${logs.join('\n')}`;
    for (const secret of [id, token, PASSWORD]) expect(dump).not.toContain(secret);
    // A random six-digit code can appear inside other digits (ids, timestamps) by chance, so the
    // bare digits are not searched: a leak is a quoted code value or a code-keyed JSON field.
    expect(dump).not.toContain(`"${code}"`);
    expect(dump).not.toMatch(/"(code|otp|digest|codeHash|code_hash)"\s*:/i);
  });
});
