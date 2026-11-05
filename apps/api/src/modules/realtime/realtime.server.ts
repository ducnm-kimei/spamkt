// The Socket.IO server of the api role (S2-15a; US-INB-07; brainstorm H1, D1, D2, D4, D10;
// invariants 1, 2, 7). WebSocket only, no client event handler, rooms carry the tenant id. Each
// instance acts on its own sockets (local registry): all get the same pub/sub events, so the Redis
// adapter serves cluster-wide operations only. Never Server#close: it closes Nest's HTTP server.
import type { Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { type AppLogger, LOG } from '@spamkt/logger';
import { API_ERROR_CODES } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { Server, type Socket } from 'socket.io';
import { type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { withTenant } from '../../platform/db/index.js';
import { WARN_INTERVAL_MS } from '../../platform/tenant/host.js';
import type { TenantResolver } from '../../platform/tenant/tenant.js';
import type { TenantPrincipal } from '../auth/auth.guard.js';
import { LIVE_SESSION_IDS_MAX, liveSessionIds } from '../auth/sessions.repository.js';
import { authenticateHandshake, type HandshakeDeps } from './realtime-auth.js';

export const REALTIME_SERVER_PATH = '/socket.io';
export const REALTIME_MAX_SOCKETS_PER_USER = 20;
export const REALTIME_REVOKED_TTL_MS = 120_000;
export const REALTIME_REVOKED_MAX = 50_000;
export const REALTIME_SWEEP_MS = 30_000;
export const REALTIME_ADAPTER_KEY = 'spamkt:sio';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const id = (v: string) => {
  if (!UUID.test(v)) throw new RangeError('room ids are lower-case UUIDs');
  return v;
};
export const tenantRoom = (t: string) => `t:${id(t)}`;
export const userRoom = (t: string, u: string) => `t:${id(t)}:u:${id(u)}`;
export const sessionRoom = (t: string, s: string) => `t:${id(t)}:s:${id(s)}`;
export interface RealtimeOptions {
  sweepMs?: number;
  revokedTtlMs?: number;
  maxSocketsPerUser?: number;
}
type NoEvents = Record<string, never>;
type Data = { principal: TenantPrincipal };
type RealtimeSocket = Socket<NoEvents, NoEvents, NoEvents, Data>;
export type RealtimeIo = Server<NoEvents, NoEvents, NoEvents, Data>;
type Sessions = Map<string, Set<RealtimeSocket>>;
const refusal = (code: string) => Object.assign(new Error(code), { data: { code } });
const child = <K, V extends object>(map: Map<K, V>, key: K, make: () => V): V =>
  map.get(key) ?? map.set(key, make()).get(key)!;
export class RealtimeServer {
  #io: RealtimeIo | undefined;
  #redis: Redis[] = [];
  #ready: Promise<void> | undefined;
  onRedis: (() => Promise<void>) | undefined;
  readonly #local = new Map<string, Map<string, Sessions>>();
  readonly #revoked = new Map<string, number>(); // `<tenant>:<session>` → until (≤ MAX, one TTL)
  readonly #warned = new Map<string, { at: number; count: number }>();
  #sweep: NodeJS.Timeout | undefined;
  #sweeping: Promise<void> | undefined;
  constructor(
    private readonly config: ApiConfig,
    private readonly resolver: TenantResolver,
    private readonly logger: AppLogger,
    private readonly options: RealtimeOptions = {},
  ) {}
  get io(): RealtimeIo | undefined {
    return this.#io;
  }
  attach(httpServer: HttpServer): void {
    const io = new Server<NoEvents, NoEvents, NoEvents, Data>(httpServer, {
      path: REALTIME_SERVER_PATH,
      transports: ['websocket'],
      serveClient: false,
      maxHttpBufferSize: 1024,
      connectTimeout: 10_000,
      allowRequest: (_req, done) =>
        void this.ready().then(
          () => done(null, true),
          () => done('REALTIME_UNAVAILABLE', false),
        ),
    });
    const jwt = this.config.auth!;
    const deps = { resolver: this.resolver, platformHost: this.config.platformHost, jwt };
    io.use((socket, next) => void this.#admit(socket, deps).then(next));
    io.on('connection', (socket) => this.#connected(socket));
    this.#io = io;
    this.#sweep = setInterval(() => void this.sweep(), this.options.sweepMs ?? REALTIME_SWEEP_MS);
    this.#sweep.unref();
  }
  /** Opens Redis at the first upgrade (allowRequest), before any Socket exists (a Socket keeps its
   * creation's adapter): the adapter, then onRedis. Failed: closed, refused, retried later. */
  ready(): Promise<void> {
    this.#ready ??= (async () => {
      const connect = () => new Redis(redisOptions(this.config.redis));
      const [pub, sub] = (this.#redis = [connect(), connect()]);
      for (const c of this.#redis) c.on('error', () => this.degraded('REALTIME_REDIS_ERROR'));
      this.#io!.adapter(createAdapter(pub, sub, { key: REALTIME_ADAPTER_KEY }));
      await sub!.ping(); // answered after the adapter's subscriptions on that connection
      await this.onRedis?.();
    })().catch((error: unknown) => {
      this.#ready = undefined;
      this.degraded('REALTIME_REDIS_UNAVAILABLE');
      this.#redis.splice(0).forEach((c) => c.disconnect());
      throw error;
    });
    return this.#ready;
  }
  /** Cuts the local sockets of these sessions; records them as revoked even when none is here. */
  disconnectSessions(tenantId: string, sessionIds: readonly string[]): number {
    const now = performance.now();
    const ttl = this.options.revokedTtlMs ?? REALTIME_REVOKED_TTL_MS;
    for (const sid of sessionIds) this.#revoked.set(`${tenantId}:${sid}`, now + ttl);
    for (const [key, until] of this.#revoked) {
      if (until > now && this.#revoked.size <= REALTIME_REVOKED_MAX) break;
      this.#revoked.delete(key); // expired, or the oldest beyond the cap
    }
    const wanted = new Set(sessionIds);
    const doomed = [...(this.#local.get(tenantId)?.values() ?? [])].flatMap((sessions) =>
      [...sessions].flatMap(([sid, sockets]) => (wanted.has(sid) ? [...sockets] : [])),
    );
    for (const socket of doomed) socket.disconnect(true);
    return doomed.length;
  }
  disconnectUser(tenantId: string, userId: string, exceptSessionId?: string): number {
    const sids = [...(this.localSessions(tenantId).get(userId) ?? [])];
    const others = sids.filter((sid) => sid !== exceptSessionId);
    return this.disconnectSessions(tenantId, others);
  }
  disconnectTenant(tenantId: string): number {
    const sids = [...this.localSessions(tenantId).values()].flatMap((s) => [...s]);
    return this.disconnectSessions(tenantId, sids);
  }
  localSessions(tenantId: string): ReadonlyMap<string, ReadonlySet<string>> {
    const users = [...(this.#local.get(tenantId) ?? [])];
    return new Map(users.map(([userId, sessions]) => [userId, new Set(sessions.keys())]));
  }
  /** Cuts local sockets whose session is no longer active; one at a time; a failed chunk: none. */
  sweep(): Promise<void> {
    this.#sweeping ??= (async () => {
      for (const tenantId of [...this.#local.keys()]) {
        const pairs = [...this.localSessions(tenantId)].flatMap(([sub, sids]) =>
          [...sids].map((sid) => ({ sub, sid })),
        );
        for (let i = 0; i < pairs.length; i += LIVE_SESSION_IDS_MAX) {
          const chunk = pairs.slice(i, i + LIVE_SESSION_IDS_MAX);
          const dead = (l: Set<string>) => chunk.flatMap((p) => (l.has(p.sid) ? [] : [p.sid]));
          await withTenant(tenantId, (tx) => liveSessionIds(tx, chunk)).then(
            (live) => this.disconnectSessions(tenantId, dead(live)),
            () => this.degraded('REALTIME_SWEEP_FAILED'),
          );
        }
      }
    })().finally(() => (this.#sweeping = undefined));
    return this.#sweeping;
  }
  /** A warn per fixed code at most once per WARN_INTERVAL_MS, with how many it stands for. */
  degraded(code: string): void {
    const last = child(this.#warned, code, () => ({ at: -Infinity, count: 0 }));
    last.count++;
    if (performance.now() - last.at < WARN_INTERVAL_MS) return;
    this.logger.warn(LOG.realtimeDegraded, { code, count: last.count });
    this.#warned.set(code, { at: performance.now(), count: 0 });
  }
  async close(): Promise<void> {
    clearInterval(this.#sweep);
    const io = this.#io;
    this.#io = undefined;
    io?.local.disconnectSockets(true); // this instance's sockets only, never the cluster's
    io?.engine.close();
    await io?.of('/').adapter.close?.();
    const quit = (c: Redis) =>
      c.status === 'ready' ? c.quit().catch(() => c.disconnect()) : c.disconnect();
    await Promise.all(this.#redis.splice(0).map(quit));
  }
  async #admit(socket: RealtimeSocket, deps: HandshakeDeps): Promise<Error | undefined> {
    const pending = authenticateHandshake(socket.request, socket.handshake.auth, deps);
    const outcome = await pending.catch(() => {
      this.degraded('REALTIME_HANDSHAKE_FAILED'); // a bug, not a refusal: reported, not thrown
      return { ok: false, code: API_ERROR_CODES.INTERNAL_ERROR } as const;
    });
    if (!outcome.ok) return refusal(outcome.code);
    const { tenantId, userId } = outcome.principal;
    const mine = [...(this.#local.get(tenantId)?.get(userId)?.values() ?? [])];
    const max = this.options.maxSocketsPerUser ?? REALTIME_MAX_SOCKETS_PER_USER;
    const full = mine.reduce((n, s) => n + s.size, 0) >= max;
    if (full) return refusal('REALTIME_TOO_MANY_CONNECTIONS');
    socket.data.principal = outcome.principal;
    return undefined;
  }
  #connected(socket: RealtimeSocket): void {
    const { tenantId: t, userId: u, sessionId: s } = socket.data.principal;
    void socket.join([tenantRoom(t), userRoom(t, u), sessionRoom(t, s)]);
    const users = child(this.#local, t, (): Map<string, Sessions> => new Map());
    const sessions = child(users, u, (): Sessions => new Map());
    child(sessions, s, () => new Set<RealtimeSocket>()).add(socket);
    socket.on('disconnect', () => {
      if (sessions.get(s)?.delete(socket) && sessions.get(s)?.size === 0) sessions.delete(s);
      if (sessions.size === 0 && users.get(u) === sessions) users.delete(u);
      if (users.size === 0 && this.#local.get(t) === users) this.#local.delete(t);
    });
    if ((this.#revoked.get(`${t}:${s}`) ?? 0) > performance.now()) socket.disconnect(true);
  }
}
