// Realtime wiring of the api role (S2-15a; US-INB-07; erd.md user_sessions: the Socket.IO hook is
// a consumer of user.sessions_revoked, never a Redis flag). Each instance cuts its own sockets of
// exactly the sessions an event names: user.sessions_revoked's sessionIds (a longer list arrives
// as one audit.auth.session_revoked per session: every revocation path writes it); tenant.suspended
// re-checks the tenant's sockets in the database. A late or replayed event (at-least-once relay,
// outbox replay) thus never cuts a session that is live; the tenant is the channel's.
import type { DynamicModule, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Inject, Injectable, Module } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { AppLogger } from '@spamkt/logger';
import { PLATFORM_TENANT_EVENTS, SESSIONS_REVOKED_EVENT, TENANT_SUSPENDED } from '@spamkt/shared';
import { SESSIONS_REVOKED_VERSION, sessionsRevokedEventSchema } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { API_CONFIG, type ApiConfig, redisOptions } from '../../platform/config/config.module.js';
import { LOGGER } from '../../platform/logger/http-logging.js';
import { EventSubscriber, type EventSubscription } from '../../platform/outbox/subscriber.js';
import { TENANT_RESOLVER, type TenantResolver } from '../../platform/tenant/tenant.js';
import { AUDIT_PAYLOAD_VERSION, auditEventType } from '../audit/audit-writer.js';
import { PermissionsService } from '../rbac/permissions.service.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { createAppointmentFanout } from './appointment-fanout.js';
import { createCallFanout } from './call-fanout.js';
import { createCampaignFanout } from './campaign-fanout.js';
import { createChannelFanout } from './channel-fanout.js';
import { createChatFanout } from './chat-fanout.js';
import { type RealtimeOptions, RealtimeServer } from './realtime.server.js';
import { createShiftFanout } from './shift-fanout.js';

type Handler<T> = (tenantId: string, data: T) => void | Promise<void>;
function on<T>(type: string, v: number, s: z.ZodType<T>, h: Handler<T>): EventSubscription {
  return { type, version: v, schema: s, handle: async (e) => h(e.tenantId, e.data as T) };
}
// The minimum of an auth.session_revoked audit payload (audit-writer.ts); actor/before pass.
const sessionRevokedAudit = z.looseObject({
  action: z.literal('auth.session_revoked'),
  object: z.strictObject({ type: z.literal('session'), id: z.uuid() }),
  after: z.looseObject({ userId: z.uuid() }),
});
export const REALTIME_SESSION_SUBSCRIPTIONS = (server: RealtimeServer): EventSubscription[] => [
  on(SESSIONS_REVOKED_EVENT, SESSIONS_REVOKED_VERSION, sessionsRevokedEventSchema, (t, data) => {
    server.disconnectSessions(t, data.sessionIds); // never "all of the user's": they may be new
  }),
  on(auditEventType('auth.session_revoked'), AUDIT_PAYLOAD_VERSION, sessionRevokedAudit, (t, d) => {
    server.disconnectSessions(t, [d.object.id]);
  }),
  on(TENANT_SUSPENDED, 1, PLATFORM_TENANT_EVENTS[TENANT_SUSPENDED][1], (t, data) => {
    if (data.tenantId !== t) throw new Error('TENANT_MISMATCH'); // as tenant-suspension.consumer
    return server.sweepTenant(t); // cut off (status, cutoff) by the database, not by the event
  }),
];

@Injectable()
export class RealtimeLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  #subscriber: EventSubscriber | undefined;
  subscriberConnection: Redis | undefined; // the event subscriber's (tests drop it: resync)
  readonly #campaign: ReturnType<typeof createCampaignFanout>;
  readonly #fanout: EventSubscription[]; // created once: a seen-id LRU, a queue per tenant each
  constructor(
    private readonly server: RealtimeServer,
    private readonly http: HttpAdapterHost,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(PermissionsService) permissions: PermissionsService,
    @Inject(LOGGER) logger: AppLogger,
  ) {
    const deps = { server, permissions, logger };
    this.#campaign = createCampaignFanout(deps);
    this.#fanout = [
      ...createChatFanout(deps).subscriptions,
      ...createChannelFanout(deps).subscriptions,
      ...createAppointmentFanout(deps).subscriptions,
      ...createCallFanout(deps).subscriptions,
      ...createShiftFanout(deps).subscriptions,
      ...this.#campaign.subscriptions,
    ];
  }
  onApplicationBootstrap(): void {
    this.server.onRedis = () => this.#subscribe();
    this.server.attach(this.http.httpAdapter.getHttpServer());
  }
  async onModuleDestroy(): Promise<void> {
    this.#campaign.close();
    await this.#subscriber?.close();
    await this.server.close();
  }
  /** Started by RealtimeServer.ready() (first upgrade); a failed attempt is closed by the next. */
  async #subscribe(): Promise<void> {
    await this.#subscriber?.close();
    const connection = new Redis({ ...redisOptions(this.config.redis), lazyConnect: true });
    this.subscriberConnection = connection;
    connection.on('error', () => this.server.degraded('REALTIME_REDIS_ERROR'));
    // Lost after a ready: ioredis re-subscribes at the next ready, then PING: resync every socket.
    let [ready, lost] = [false, false];
    const loss = () => (lost ||= ready);
    for (const name of ['close', 'end', 'reconnecting']) connection.on(name, loss);
    connection.on('ready', () => {
      if (ready && lost) {
        lost = false;
        const resync = () => this.server.subscriberReady(true);
        void Promise.resolve().then(() => connection.ping().then(resync, loss));
      }
      ready = true;
    });
    const subs = [...REALTIME_SESSION_SUBSCRIPTIONS(this.server), ...this.#fanout];
    this.#subscriber = new EventSubscriber(connection, subs, (code) => this.server.degraded(code));
    await this.#subscriber.start();
  }
}

@Module({})
export class RealtimeModule {
  static forRoot(options: RealtimeOptions = {}): DynamicModule {
    const inject = [API_CONFIG, TENANT_RESOLVER, LOGGER];
    const useFactory = (config: ApiConfig, resolver: TenantResolver, logger: AppLogger) =>
      new RealtimeServer(config, resolver, logger, options);
    return {
      module: RealtimeModule,
      imports: [RbacModule],
      providers: [{ provide: RealtimeServer, inject, useFactory }, RealtimeLifecycle],
      exports: [RealtimeServer],
    };
  }
}
