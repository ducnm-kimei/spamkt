// Shared harness of the session endpoint suites (S1-09e/f): a real Nest server built by createApp
// (TenantMiddleware, SameOriginGuard, AuthGuard, PermissionGuard, ProblemFilter) over the Compose
// Postgres/Redis, a host -> tenant stub resolver, and signed-in users with real sessions and
// access tokens. No external service.
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createLogger } from '@spamkt/logger';
import { problemSchema } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../../src/app.module.js';
import { users } from '../../src/db/schema/index.js';
import { createSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken, signAccessToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { withTenant } from '../../src/platform/db/index.js';
import { send } from './http.js';

export const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const hosts = new Map<string, string>();
let seq = 0;

export interface Server {
  readonly app: NestExpressApplication;
  readonly port: number;
}

export async function startServer(): Promise<Server> {
  const resolver = {
    resolve: async (req: IncomingMessage) => {
      const tenantId = hosts.get((req.headers.host ?? '').split(':', 1)[0]!);
      if (tenantId === undefined) throw new Error('unknown host in test');
      return tenantId;
    },
  };
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: resolver,
  });
  await app.listen(0, '127.0.0.1');
  return { app, port: (app.getHttpServer().address() as AddressInfo).port };
}

export const bindHost = (host: string, tenantId: string) => hosts.set(host, tenantId);

export const call = (
  server: Server,
  method: 'GET' | 'POST' | 'DELETE',
  host: string,
  path: string,
  token?: string,
) =>
  send(server.port, method, `${host}:${server.port}`, path, {
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });

export const json = (text: string) => JSON.parse(text) as Record<string, unknown>;
export const codeOf = (reply: { status: number; text: string }) =>
  `${reply.status} ${reply.status >= 400 ? problemSchema.parse(json(reply.text)).code : ''}`.trim();

export interface SignedIn {
  readonly userId: string;
  readonly sid: string;
  readonly token: string;
}

/** A session (and its access token) of an existing user. */
export async function openSession(tenantId: string, userId: string): Promise<SignedIn> {
  const session = await withTenant(tenantId, (tx) =>
    createSession(
      tx,
      { userId, refreshTokenDigest: generateRefreshToken().digest },
      { idleSeconds: auth.refreshIdleTtlSeconds, absoluteSeconds: auth.refreshAbsoluteTtlSeconds },
    ),
  );
  const token = await signAccessToken(auth, {
    tid: tenantId,
    sub: userId,
    sid: session.sessionId,
  });
  return { userId, sid: session.sessionId, token };
}

/** An active user with one live session. */
export async function signedIn(tenantId: string, fullName: string): Promise<SignedIn> {
  const userId = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(users).values({
      id: userId,
      tenantId,
      fullName,
      phoneE164: `+849${String(20000000 + ++seq).slice(-8)}`,
      email: `${userId}@spa.vn`,
      status: 'active',
    }),
  );
  return openSession(tenantId, userId);
}
