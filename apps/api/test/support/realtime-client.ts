// TEST-ONLY harness of the realtime suites (S2-15a): a real Nest server built by createApp on
// 127.0.0.1:0 with a host -> tenant stub resolver and a captured log, and a socket.io-client in
// Node that chooses the Host header (extraHeaders) and never leaves the loopback. Every socket
// opened here is closed after each test.
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createLogger } from '@spamkt/logger';
import { io, type Socket } from 'socket.io-client';
import { afterEach } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  REALTIME_SERVER_PATH,
  type RealtimeOptions,
  RealtimeServer,
} from '../../src/modules/realtime/realtime.server.js';
import type { ApiConfig } from '../../src/platform/config/config.module.js';
import type { TenantResolver } from '../../src/platform/tenant/tenant.js';
import { config as testConfig } from './session-http.js';

export type { Socket };

const hosts = new Map<string, string>();
/** Host name (no port) -> tenant id of the stub resolver. */
export const bindRealtimeHost = (host: string, tenantId: string) => hosts.set(host, tenantId);

/** Resolves the Host name as the stub map says; an unknown host rejects (not a DB outage). */
export const stubResolver: TenantResolver = {
  resolve: async (req: IncomingMessage) => {
    const tenantId = hosts.get((req.headers.host ?? '').split(':', 1)[0]!.toLowerCase());
    if (tenantId === undefined) throw new Error('unknown host in test');
    return tenantId;
  },
};

export interface RealtimeHarness {
  readonly app: NestExpressApplication;
  readonly port: number;
  readonly server: RealtimeServer;
  /** Every log line written so far (raw JSON text). */
  readonly logs: () => string;
}

export async function startRealtime(
  options: { realtime?: RealtimeOptions; config?: ApiConfig; resolver?: TenantResolver } = {},
): Promise<RealtimeHarness> {
  let raw = '';
  const logger = createLogger('debug', { write: (line: string) => void (raw += line) });
  const app = await createApp(options.config ?? testConfig, logger, [], {
    tenantResolver: options.resolver ?? stubResolver,
    realtime: options.realtime,
  });
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  return { app, port, server: app.get(RealtimeServer), logs: () => raw };
}

export interface ConnectOptions {
  readonly headers?: Record<string, string>;
  readonly path?: string;
  readonly transports?: ('websocket' | 'polling')[];
  readonly query?: Record<string, string>;
  /** Replaces the `auth` payload built from the token. */
  readonly auth?: Record<string, unknown>;
}

const open = new Set<Socket>();
afterEach(() => {
  for (const socket of open) socket.close();
  open.clear();
});

/** A connected socket, or a rejection whose message is the `connect_error` data.code (else the
 * transport error's message, e.g. `websocket error`, `timeout`). */
export function connectSocket(
  port: number,
  host: string,
  token: string | undefined,
  opts: ConnectOptions = {},
): Promise<Socket> {
  const socket = io(`http://127.0.0.1:${port}`, {
    path: opts.path ?? REALTIME_SERVER_PATH,
    transports: opts.transports ?? ['websocket'],
    reconnection: false,
    forceNew: true,
    timeout: 5_000,
    extraHeaders: { host: `${host}:${port}`, ...opts.headers },
    auth: opts.auth ?? (token === undefined ? {} : { token }),
    ...(opts.query === undefined ? {} : { query: opts.query }),
  });
  open.add(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (error: Error) => {
      socket.close();
      const code = (error as { data?: { code?: unknown } }).data?.code;
      reject(new Error(typeof code === 'string' ? code : error.message));
    });
  });
}

/** 'connected' (the socket is closed again), or the refusal code of connectSocket. */
export const outcomeOf = (pending: Promise<Socket>): Promise<string> =>
  pending.then(
    (socket) => {
      socket.close();
      return 'connected';
    },
    (error: Error) => error.message,
  );

/** Milliseconds until `socket` disconnects (0 if it already has); rejects after `ms`. */
export function waitDisconnect(socket: Socket, ms: number): Promise<number> {
  const start = performance.now();
  if (!socket.connected) return Promise.resolve(0);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`still connected after ${ms} ms`)), ms);
    socket.once('disconnect', () => {
      clearTimeout(timer);
      resolve(performance.now() - start);
    });
  });
}

/** Resolves after `ms`; for "stays connected" checks. */
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
