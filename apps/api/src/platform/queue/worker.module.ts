// Worker role: transactional core stream ingest, outbox relay and registered BullMQ jobs.
// Shutdown awaits ingest before workers, relay and the DatabaseLifecycle spa_app pool.
// `send` (S2-14c, #102): relayOwnership(accountOfTenant) proves send accounts; a `true` also starts
// the account's send Worker and records its queue in SEND_QUEUES_KEY (read at start and every 30 s).
import {
  type DynamicModule,
  Inject,
  Injectable,
  type INestApplicationContext,
  Module,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { accountOfQueue, QUEUE_PREFIX, type QueueName, sendQueueName } from '@spamkt/shared';
import { type AppLogger, type DestinationStream } from '@spamkt/logger';
import {
  CoreStreamConsumer,
  createIngestLogger,
} from '../../modules/channel/inbound/core-consumer.js';
import { createIngestProcessor, removedAccounts } from '../../modules/channel/inbound/ingest.js';
import { DeadLetterWatch } from '../../modules/channel/inbound/dead-letter-watch.js';
import {
  createStatusHandler,
  createStatusLogger,
} from '../../modules/channel/inbound/status-ingest.js';
import { accountOfTenant } from '../../modules/channel/channel-account.repository.js';
import {
  createMessageHandler,
  createProfileLogger,
} from '../../modules/chat/inbound/message-ingest.js';
import { createProfileHint } from '../../modules/channel/inbound/profile-client.js';
import { processDueProfileLookups } from '../../modules/channel/inbound/profile-sweep.js';
import {
  avatarBackfillHandlers,
  createAvatarBackfillLogger,
} from '../../modules/channel/inbound/avatar-backfill.js';
import {
  CONTACT_SWEEP_JOB,
  CONTACT_SWEEP_MORE_MS,
  createContactSweepLogger,
  processContactCustomers,
} from '../../modules/channel/inbound/contact-sweep.js';
import { phoneBlindIndex } from '../../modules/customer/customer-write.service.js';
import { sql } from 'drizzle-orm';
import { resolveCoreSendLimits, type CoreSendLimits } from '../../modules/chat/send/send-rate.js';
import { createSendHandlers, SEND_REDIS_OPTIONS } from '../../modules/chat/send/send.processor.js';
import { avatarFetchHandlers } from '../../modules/channel/avatar-fetch.job.js';
import { mediaDownloadHandlers } from '../../modules/chat/media/media-download.job.js';
import { createSafeMediaFetch } from '../../modules/chat/media/safe-fetch.js';
import { MediaStorage } from '../storage/media-storage.js';
import { ExportStorage } from '../storage/export-storage.js';
// S3-15d2 (US-PUSH-03,05; brainstorm §3.6; invariants 1,2,4,7): use the d1 runner.
import { CryptoModule } from '../crypto/crypto.module.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { createCustomerPushHandlers } from '../../modules/portal/push/customer-push.job.js';
import { createPushDeliveryHandlers } from '../../modules/push/push-delivery.js';
import type { PushTransport } from '../../modules/push/push-transport.js';
import { PermissionsService } from '../../modules/rbac/permissions.service.js';
import {
  createPermissionCacheRedis,
  PermissionCache,
} from '../../modules/rbac/permission-cache.js';
import { recallHandler } from '../../modules/chat/inbound/recall.js';
import { PROPOSAL_EXPIRY_HANDLERS } from '../../modules/booking/appointment-expiry.job.js';
import { createAppointmentNotifyHandlers } from '../../modules/booking/appointment-notify.js';
import { createCampaignNotifyHandlers } from '../../modules/campaign/campaign-notify.js';
import { createShiftNotifyHandlers } from '../../modules/shift/shift-notify.js';
import { PENDING_OVERDUE_HANDLERS } from '../../modules/booking/appointment-overdue.job.js';
import { createNoticeLookupHandlers } from '../../modules/booking/appointment-notice-lookup.job.js';
import {
  type PhoneLookupInput,
  requestPhoneLookup,
} from '../../modules/channel/phone-lookup.client.js';
import { requestZaloProfile } from '../../modules/channel/inbound/profile-client.js';
import { APPOINTMENT_REMINDER_HANDLERS } from '../../modules/booking/appointment-reminder.job.js';
import {
  CAMPAIGN_DISPATCH_HANDLERS,
  createCampaignDispatchHandlers,
} from '../../modules/campaign/campaign-dispatch.job.js';
import { CALL_TIMEOUT_HANDLERS } from '../../modules/call/call-timeout.job.js';
import { CAMPAIGN_TICK_HANDLERS } from '../../modules/campaign/campaign-tick.job.js';
import { OPT_OUT_DETECT_HANDLERS } from '../../modules/customer/opt-out-detect.job.js';
import { createFilePurgeHandlers } from '../../modules/customer/file-purge.job.js';
import { CUSTOMER_IMPORT_HANDLERS } from '../../modules/customer/import/import.job.js';
import {
  createImportLookupHandlers,
  IMPORT_PROFILE_WAIT_MS,
} from '../../modules/customer/import/import-lookup.job.js';
import { ImportStorage } from '../storage/import-storage.js';
import { createCustomerExportHandlers } from '../../modules/customer/customer-export.job.js';
import { createSlaCheckHandlers } from '../../modules/chat/sla/sla-check.js';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import {
  type ApiConfig,
  ApiConfigModule,
  InjectApiConfig,
  redisOptions,
} from '../config/config.module.js';
import { tenantSuspendedSubscription } from '../../modules/auth/tenant-suspension.consumer.js';
import {
  channelDownSubscription,
  withCampaignTenantStop,
} from '../../modules/campaign/campaign-stop.consumer.js';
import {
  appointmentCompletedSubscription,
  customerCreatedSubscription,
  packageExpiringSubscription,
} from '../../modules/campaign/campaign-trigger.consumer.js';
import { messageReceivedReplySubscription } from '../../modules/campaign/campaign-reply.consumer.js';
import { campaignBookingProgressSubscriptions } from '../../modules/campaign/campaign-report-progress.consumer.js';
import { inventoryAutoDeductSubscription } from '../../modules/inventory/auto-deduct.consumer.js';
import { INVENTORY_ALERT_HANDLERS } from '../../modules/inventory/inventory-alert.job.js';
import { CODE_SCRUB_HANDLERS } from '../../modules/portal/auth/code-scrub.job.js';
import { INVENTORY_RECONCILE_HANDLERS } from '../../modules/inventory/inventory-reconcile.job.js';
import {
  CUSTOMER_PACKAGE_RECONCILE_HANDLERS,
  customerPackageAutoUseSubscription,
} from '../../modules/customer/packages/customer-package-auto-use.js';
import { CUSTOMER_PACKAGE_EXPIRY_HANDLERS } from '../../modules/customer/packages/customer-package-expiry.job.js';
import { TOKEN_CLEANUP_HANDLERS } from '../../modules/auth/token-cleanup.job.js';
import { HOLD_CLEANUP_HANDLERS } from '../../modules/booking/hold-cleanup.job.js';
import { APPOINTMENT_PAST_DUE_HANDLERS } from '../../modules/booking/appointment-past-due.job.js';
import { CUSTOMER_BALANCE_EXPIRY_HANDLERS } from '../../modules/customer/billing/customer-balance-expiry.job.js';
import { closeOutboxRelay, DatabaseLifecycle, openOutboxRelay } from '../db/index.js';
import { LOGGER, loggerModule, NestLogger } from '../logger/http-logging.js';
import { type EventSubscription, EventSubscriber } from '../outbox/subscriber.js';
import {
  createRelayLogger,
  OutboxPublisher,
  OutboxRelayLoop,
  type RelayAccountOwnership,
  type RelayLoopOptions,
  relayOwnership,
  SEND_QUEUES_KEY,
} from '../outbox/relay.js';
import {
  createJobLogger,
  type JobHandlers,
  jobProcessor,
  type JobProcessorOptions,
} from './index.js';

/** One queue this worker consumes, with its handlers (jobProcessor). */
export interface WorkerRegistration {
  readonly queue: QueueName;
  readonly handlers: JobHandlers;
  readonly options?: JobProcessorOptions;
  /** Parallel jobs on a shared queue (default 4); a send queue is always serial, in this process
   * (concurrency 1) and across processes (global concurrency 1), invariant 6. */
  readonly concurrency?: number;
}

/** The processors of the production worker. maintenance: expired session / token cleanup per
 * tenant (S1-06e), one job at a time per process (light, bounded deletes). */
export const WORKER_REGISTRATIONS: readonly WorkerRegistration[] = [
  {
    queue: 'maintenance',
    handlers: {
      ...TOKEN_CLEANUP_HANDLERS,
      ...HOLD_CLEANUP_HANDLERS,
      ...APPOINTMENT_PAST_DUE_HANDLERS,
      ...INVENTORY_RECONCILE_HANDLERS,
      ...CUSTOMER_PACKAGE_RECONCILE_HANDLERS,
      ...CUSTOMER_PACKAGE_EXPIRY_HANDLERS,
      ...INVENTORY_ALERT_HANDLERS,
      ...CODE_SCRUB_HANDLERS,
      ...CUSTOMER_BALANCE_EXPIRY_HANDLERS,
    },
    concurrency: 1,
  },
  // S3-16c (US-INB-14; brainstorm §3.4): sla.check alerts of overdue waits.
  {
    queue: 'reminder',
    handlers: {
      ...createSlaCheckHandlers(),
      ...PROPOSAL_EXPIRY_HANDLERS,
      ...PENDING_OVERDUE_HANDLERS,
      ...createAppointmentNotifyHandlers(),
      ...createShiftNotifyHandlers(),
      ...createCampaignNotifyHandlers(),
      ...APPOINTMENT_REMINDER_HANDLERS,
      ...OPT_OUT_DETECT_HANDLERS,
      ...CALL_TIMEOUT_HANDLERS,
    },
    concurrency: 4,
  },
  // S6-09a and S7-07c: dispatch feeds broadcasts/continuous slots; tick advances continuous chains.
  {
    queue: 'campaign',
    handlers: { ...CAMPAIGN_DISPATCH_HANDLERS, ...CAMPAIGN_TICK_HANDLERS },
    concurrency: 2,
  },
];

/** Adds configured tenant maintenance handlers without replacing existing registrations. */
export function mergeMaintenanceHandlers(
  registrations: readonly WorkerRegistration[],
  handlers: JobHandlers,
): WorkerRegistration[] {
  const merged = [...registrations];
  const index = merged.findIndex((registration) => registration.queue === 'maintenance');
  if (index < 0) return merged;
  const current = merged[index]!;
  merged[index] = { ...current, handlers: { ...current.handlers, ...handlers } };
  return merged;
}

/** Adds handlers to the registration of `queue` (any queue); no registration = unchanged. */
export function mergeQueueHandlers(
  registrations: readonly WorkerRegistration[],
  queue: QueueName,
  handlers: JobHandlers,
): WorkerRegistration[] {
  const merged = [...registrations];
  const index = merged.findIndex((registration) => registration.queue === queue);
  if (index < 0) return merged;
  const current = merged[index]!;
  merged[index] = { ...current, handlers: { ...current.handlers, ...handlers } };
  return merged;
}

/** The pub/sub subscriptions of the production worker (S1-16m). S6-10c stops campaigns on tenant
 * suspension or channel down; S7-08b/c enroll running campaigns from appointment/customer events;
 * S7-10a attributes message.received replies after ingest commits.
 * S7-11c emits campaign.progress for replies and campaign bookings. */
export const WORKER_SUBSCRIPTIONS: readonly EventSubscription[] = [
  withCampaignTenantStop(tenantSuspendedSubscription) as EventSubscription,
  channelDownSubscription as EventSubscription,
  customerCreatedSubscription as EventSubscription,
  packageExpiringSubscription as EventSubscription,
  messageReceivedReplySubscription as EventSubscription,
  ...campaignBookingProgressSubscriptions.map((s) => {
    if (s.type !== appointmentCompletedSubscription.type) return s as EventSubscription;
    // EventSubscriber keeps one handler per type. Preserve enrollment and isolate both failures.
    return {
      ...s,
      handle: async (event) => {
        const results = await Promise.allSettled([
          s.handle(event),
          appointmentCompletedSubscription.handle({
            ...event,
            data: appointmentCompletedSubscription.schema.parse(event.data),
          }),
          Promise.resolve().then(() =>
            inventoryAutoDeductSubscription.handle({
              ...event,
              data: inventoryAutoDeductSubscription.schema.parse(event.data),
            }),
          ),
          Promise.resolve().then(() =>
            customerPackageAutoUseSubscription.handle({
              ...event,
              data: customerPackageAutoUseSubscription.schema.parse(event.data),
            }),
          ),
        ]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      },
    } as EventSubscription;
  }),
];

export interface WorkerOptions {
  readonly ingest?: boolean;
  readonly media?: boolean;
  /** S3-15d2 (US-PUSH-03; brainstorm §3.6; invariant 10): production passes {};
   * transport is test injection only, like DevPushServiceOptions.transport. */
  readonly push?: { readonly transport?: PushTransport };
  /** Isolated stream keys for tests only. */
  readonly ingestKeys?: { indexKey: string; deadLetterKey: string };
  /** Dead-letter stream keys and timing (tests only; default the shared streams, every 5 min). */
  readonly deadLetterWatch?: ConstructorParameters<typeof DeadLetterWatch>[2];
  readonly registrations: readonly WorkerRegistration[];
  /** Pub/sub subscriptions (default none; production passes WORKER_SUBSCRIPTIONS). */
  readonly subscriptions?: readonly EventSubscription[];
  readonly relay?: RelayLoopOptions;
  /** The relay's send ownership provider (relay.ts, #102). Without it and without `send`, every
   * send job is dead-lettered RELAY_ACCOUNT_UNVERIFIED (deny by default, warned at start). */
  readonly accountOwnership?: RelayAccountOwnership;
  /** Consume the per-account send queues (the send processor); limits may only tighten. */
  readonly send?: { readonly limits?: Partial<CoreSendLimits>; readonly timing?: SendTiming };
  /** Where the worker's own log lines go: main()'s destination (shared stdout by default). */
  readonly destination?: DestinationStream;
}
const WORKER_OPTIONS = Symbol('WORKER_OPTIONS');
type SendTiming = NonNullable<Parameters<typeof createSendHandlers>[0]['timing']>;
export const MAX_SEND_WORKERS = 500; // per process: each Worker holds a blocking connection
export { SEND_QUEUES_KEY };

@Injectable()
export class WorkerRuntime implements OnModuleDestroy {
  private consumer: CoreStreamConsumer | undefined;
  private deadLetters: DeadLetterWatch | undefined;
  private redis: Redis | undefined;
  private pushRedis: Redis | undefined;
  private lookupRedis: Redis | undefined;
  private pushPermissionRedis: Redis | undefined;
  private exportLockRedis: Redis | undefined;
  private exportStorage: ExportStorage | undefined;
  private publisher: OutboxPublisher | undefined;
  private loop: OutboxRelayLoop | undefined;
  private subscriber: EventSubscriber | undefined;
  private workers: Worker[] = [];
  private sendHandlers: ReturnType<typeof createSendHandlers> | undefined;
  private importStorage: ImportStorage | undefined;
  private readonly sendQueues = new Set<QueueName>();
  private discovery: NodeJS.Timeout | undefined;
  private stopping = false;
  private sendFull = false;
  private addWorker: ((registration: WorkerRegistration) => Promise<void>) | undefined;
  private readonly logger;
  private readonly jobLogger;

  constructor(
    @InjectApiConfig() private readonly config: ApiConfig,
    @Inject(LOGGER) private readonly appLogger: AppLogger,
    @Inject(WORKER_OPTIONS) private readonly options: WorkerOptions,
    @Inject(CryptoService) private readonly crypto: CryptoService,
  ) {
    this.logger = createRelayLogger(config.logLevel, options.destination);
    this.jobLogger = createJobLogger(config.logLevel, options.destination);
  }

  /** Starts the relay loop and the processors; on a throw, close the context (main() does). */
  async start(): Promise<void> {
    const { config, logger, options } = this;
    openOutboxRelay(this.appLogger);
    // Fails fast instead of queueing while Redis is down: the batch stops, its rows stay pending.
    const connect = () => new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
    const redis = connect(); // queue settings below
    redis.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
    this.redis = redis;
    const send = options.send;
    const mediaStorage =
      config.storage === undefined ? undefined : new MediaStorage(config.storage, config.nodeEnv);
    this.sendHandlers =
      send &&
      createSendHandlers({
        // Limiter commands only (no blocking command): bounded, they fail instead of hanging the
        // job while Redis is away. The gateway wait duplicates it with its own options.
        connect: () => new Redis({ ...redisOptions(config.redis), ...SEND_REDIS_OPTIONS }),
        limits: resolveCoreSendLimits(send.limits),
        ...(send.timing && { timing: send.timing }),
        ...(mediaStorage && {
          loadMedia: (tenantId: string, key: string) => mediaStorage.getObject(tenantId, key),
        }),
      });
    const owns = relayOwnership(accountOfTenant);
    const ownership =
      options.accountOwnership ??
      (send &&
        (async (tenantId: string, id: string) => {
          const answer = await owns(tenantId, id);
          if (answer) {
            this.ensureSendWorker(sendQueueName(id)); // fire and forget: never changes the answer
            this.redis
              ?.sadd(SEND_QUEUES_KEY, sendQueueName(id))
              .catch((err: unknown) => logger.warn('redis.error', { err }));
          }
          return answer;
        }));
    // The publisher owns its connection: it recreates one stuck on a publish (relay.ts).
    this.publisher = new OutboxPublisher(connect, logger, ownership);
    this.loop = new OutboxRelayLoop(this.publisher, logger, options.relay);
    // Deny by default (relay.ts): the relay here routes every send, whatever this worker consumes.
    // Said once, before the first batch, instead of silently dead-lettering every send.
    if (!ownership) {
      logger.warn('worker.ownership_missing', { code: 'RELAY_ACCOUNT_UNVERIFIED' });
    }
    this.loop.start();
    if (send) {
      await this.discover();
      this.discovery = setInterval(() => void this.discover(), 30_000).unref();
    }
    if (options.ingest !== false) {
      const ingestLogger = createIngestLogger(config.logLevel, options.destination);
      this.consumer = new CoreStreamConsumer({
        connect: () => new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: null }),
        process: createIngestProcessor(
          {
            message: createMessageHandler(ingestLogger, {
              phoneIndex: (tx, tenantId, phone) =>
                phoneBlindIndex(this.crypto, tx, tenantId, phone),
              profileLogger: createProfileLogger(config.logLevel, options.destination),
            }),
            recall: recallHandler,
            status: createStatusHandler(createStatusLogger(config.logLevel, options.destination)),
          },
          {
            profileHint: createProfileHint(redis, config.channel.profileInlineWaitMs),
          },
        ),
        removedAccounts: (tenantId, ids) => removedAccounts(tenantId, ids),
        logger: ingestLogger,
        options: { ...config.channel.ingest, ...options.ingestKeys },
      });
      await this.consumer.start();
      // Dead letters are kept, never silent (S2-21c): a periodic count on the shared connection.
      this.deadLetters = new DeadLetterWatch(redis, ingestLogger, options.deadLetterWatch);
      this.deadLetters.start();
    }
    const subscriptions = options.subscriptions ?? [];
    if (subscriptions.length > 0) {
      // A connection of its own (a subscribed connection cannot issue other commands).
      const connection = connect();
      connection.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
      this.subscriber = new EventSubscriber(connection, subscriptions, (code, err) =>
        logger.warn('relay.event_failed', { code: `SUBSCRIBER_${code}`, err }),
      );
      await this.subscriber.start();
    }
    // S7-14c/d: imports and exports share the customer.file_purge dispatcher in maintenance.
    const importStorage = (this.importStorage = new ImportStorage(config));
    const exportHandlers: JobHandlers = config.storage
      ? (() => {
          const lockRedis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
          lockRedis.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
          this.exportLockRedis = lockRedis;
          const exportStorage = new ExportStorage(config);
          this.exportStorage = exportStorage;
          return createCustomerExportHandlers({ storage: exportStorage, redis: lockRedis });
        })()
      : {};
    const exportPurge = exportHandlers['customer.file_purge']?.[1];
    const exportPurgeRunner = exportPurge && 'run' in exportPurge ? exportPurge : undefined;
    const contactSweepLogger = createContactSweepLogger(config.logLevel, options.destination);
    const customerHandlers: JobHandlers = {
      'channel.profile_sweep': {
        1: {
          run: async (_data, job) => {
            await processDueProfileLookups(job.tenantId, { redis, crypto: this.crypto });
            const next = await job.inTenant(
              async (tx) =>
                (
                  await tx.execute<{ delay: number | null }>(sql`
              SELECT extract(epoch FROM (min(l.next_attempt_at) - now())) * 1000 AS delay
              FROM zalo_profile_lookups l JOIN channel_accounts a
                ON a.tenant_id = l.tenant_id AND a.id = l.channel_account_id
              WHERE l.status = 'pending' AND a.lifecycle = 'active'`)
                ).rows[0]!.delay,
            );
            if (next !== null) await job.delay(Math.max(1000, Number(next)));
          },
        },
      },
      // S15-15e: friends with a globalId become zalo_sync customers; armed by status ingest per
      // bucket, continues while a batch fills (5 s), ends when idle (the next bucket re-arms).
      [CONTACT_SWEEP_JOB]: {
        1: {
          run: async (_data, job) => {
            const result = await processContactCustomers(job.tenantId, {
              logger: contactSweepLogger,
              crypto: this.crypto,
            });
            if (result.more) await job.delay(CONTACT_SWEEP_MORE_MS);
          },
        },
      },
      // S26-02d: bounded avatar backfill for non-friend users, armed per 30-minute bucket.
      ...avatarBackfillHandlers({
        redis,
        logger: createAvatarBackfillLogger(config.logLevel, options.destination),
      }),
      ...exportHandlers,
      ...createFilePurgeHandlers(importStorage, exportPurgeRunner),
      ...CUSTOMER_IMPORT_HANDLERS(importStorage, this.crypto),
    };
    const lookupRedis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
    this.lookupRedis = lookupRedis;
    lookupRedis.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
    const lookup = (i: PhoneLookupInput) =>
      requestPhoneLookup(lookupRedis, i).then((r) => r.result);
    const importLookupHandlers = createImportLookupHandlers({
      storage: importStorage,
      crypto: this.crypto,
      lookup,
      profile: async (i) => {
        const reply = await requestZaloProfile(lookupRedis, i, IMPORT_PROFILE_WAIT_MS);
        return reply?.status === 'found' ? reply : null;
      },
    });
    const registrations = mergeQueueHandlers(
      mergeQueueHandlers(
        mergeMaintenanceHandlers(options.registrations, {
          ...customerHandlers,
          ...importLookupHandlers,
        }),
        'reminder',
        createNoticeLookupHandlers(lookup),
      ),
      'campaign',
      createCampaignDispatchHandlers({ lookup }),
    );
    if (config.storage === undefined) {
      logger.warn('worker.customer_export_disabled', { code: 'STORAGE_MISSING' });
    }
    if (options.media) {
      if (config.storage) {
        // S26-02b: media downloads and avatar fetches share the media queue and its two slots.
        const fetch = createSafeMediaFetch();
        const storage = mediaStorage ?? new MediaStorage(config.storage, config.nodeEnv);
        registrations.push({
          queue: 'media',
          handlers: {
            ...mediaDownloadHandlers({
              fetch,
              storage,
              logLevel: config.logLevel,
              destination: options.destination,
            }),
            ...avatarFetchHandlers({
              fetch,
              storage,
              logLevel: config.logLevel,
              destination: options.destination,
            }),
          },
          concurrency: 2,
        });
      } else logger.warn('worker.media_disabled', { code: 'STORAGE_MISSING' });
    }
    // S3-15d2 (US-PUSH-03,05; brainstorm §3.6; invariants 1,2,4): own clients, closed
    // after the workers so in-flight permission checks and delivery claims can finish.
    if (options.push) {
      this.pushPermissionRedis = createPermissionCacheRedis(config.redis);
      const permissions = new PermissionsService(
        new PermissionCache(this.pushPermissionRedis, { logger: this.appLogger }),
      );
      const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
      this.pushRedis = redis;
      redis.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
      registrations.push({
        queue: 'push',
        handlers: {
          ...createPushDeliveryHandlers({
            config,
            permissions,
            crypto: this.crypto,
            redis,
            logger: this.appLogger,
            transport: options.push.transport,
          }),
          ...createCustomerPushHandlers({
            config,
            crypto: this.crypto,
            transport: options.push.transport,
          }),
        },
        concurrency: 4,
      });
    }
    const addWorker = async (registration: WorkerRegistration) => {
      const { queue, handlers, options: processorOptions, concurrency = 4 } = registration;
      const send = accountOfQueue(queue) !== undefined;
      const limit = send ? { rateLimit: (ms: number) => worker.rateLimit(ms) } : {}; // its Worker
      const processor = jobProcessor(queue, handlers, this.jobLogger, {
        ...limit,
        ...processorOptions,
      });
      if (send) {
        // Stored on the queue in Redis and enforced when any worker takes a job: one send at a
        // time per Zalo account however many worker processes run. Set before this one consumes.
        const settings = new Queue(queue, { connection: redis, prefix: QUEUE_PREFIX });
        try {
          await settings.setGlobalConcurrency(1);
        } finally {
          await settings.close(); // the connection is shared: it stays open
        }
      }
      if (this.stopping) return;
      const worker = new Worker(queue, processor, {
        // A blocking connection of its own; BullMQ requires maxRetriesPerRequest null for it.
        connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
        prefix: QUEUE_PREFIX,
        concurrency: send ? 1 : concurrency,
      });
      worker.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
      this.workers.push(worker);
    };
    for (const registration of registrations) await addWorker(registration);
    this.addWorker = addWorker;
    for (const queue of this.sendQueues) this.startSend(queue); // proved before this point
    logger.info('worker.started', { count: this.workers.length });
  }

  /** The send Worker of `queue`, once per process, at most MAX_SEND_WORKERS (fire and forget). */
  private ensureSendWorker(queue: QueueName): void {
    if (!this.sendHandlers || this.stopping || this.sendQueues.has(queue)) return;
    if (this.sendQueues.size >= MAX_SEND_WORKERS) {
      if (!this.sendFull) this.logger.warn('redis.error', { code: 'SEND_WORKERS_FULL' });
      this.sendFull = true;
      return;
    }
    this.sendQueues.add(queue);
    if (this.addWorker) this.startSend(queue); // else start() does once its processors run
  }

  private startSend(queue: QueueName): void {
    const options = { accountBelongsToTenant: accountOfTenant };
    const handlers = this.sendHandlers!.handlers;
    this.addWorker!({ queue, handlers, options }).catch((err: unknown) => {
      this.sendQueues.delete(queue); // asked again on the next discovery
      this.logger.warn('redis.error', { code: 'SEND_WORKER_FAILED', err });
    });
  }

  /** Starts the Worker of every recorded send queue this process does not consume yet. */
  private async discover(): Promise<void> {
    const members = await this.redis!.smembers(SEND_QUEUES_KEY).catch((err: unknown) => {
      this.logger.warn('redis.error', { code: 'SEND_DISCOVERY_FAILED', err });
      return [];
    });
    for (const m of members) if (accountOfQueue(m)) this.ensureSendWorker(m as QueueName);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.discovery);
    await this.deadLetters?.stop();
    this.deadLetters = undefined;
    try {
      await this.consumer?.stop();
    } catch (error) {
      this.logger.warn('redis.error', { code: 'INGEST_STOP_FAILED', err: error });
    }
    this.consumer = undefined;
    await this.loop?.stop();
    await this.subscriber?.close();
    this.subscriber = undefined;
    const workers = this.workers;
    this.workers = [];
    await Promise.allSettled(workers.map((worker) => worker.close()));
    this.exportLockRedis?.disconnect();
    this.exportLockRedis = undefined;
    this.exportStorage?.onModuleDestroy();
    this.exportStorage = undefined;
    this.pushRedis?.disconnect();
    this.lookupRedis?.disconnect();
    this.lookupRedis = undefined;
    this.pushPermissionRedis?.disconnect();
    this.pushRedis = this.pushPermissionRedis = undefined;
    this.importStorage?.onModuleDestroy(); // after the workers: no purge is in flight
    this.importStorage = undefined;
    await this.sendHandlers?.close();
    this.sendHandlers = undefined;
    await this.publisher?.close();
    this.redis?.disconnect(); // every publish has settled: nothing is left to send
    this.loop = this.publisher = this.redis = undefined;
    await closeOutboxRelay();
    this.logger.info('worker.stopped', { count: workers.length });
  }
}

/** DatabaseLifecycle (spa_app pool) first, so it opens before and closes after WorkerRuntime. */
@Module({ imports: [CryptoModule], providers: [DatabaseLifecycle, WorkerRuntime] })
export class WorkerModule {}

/** Builds the worker's application context. Nest initializes it here (the spa_app pool opens);
 * the relay and the processors start only with startWorker(). */
export function createWorker(
  config: ApiConfig,
  logger: AppLogger,
  options: WorkerOptions = {
    registrations: WORKER_REGISTRATIONS,
    subscriptions: WORKER_SUBSCRIPTIONS,
  },
): Promise<INestApplicationContext> {
  const root: DynamicModule = {
    module: WorkerModule,
    imports: [ApiConfigModule.forRoot(config), loggerModule(logger)],
    providers: [{ provide: WORKER_OPTIONS, useValue: options }],
  };
  return NestFactory.createApplicationContext(root, {
    logger: new NestLogger(logger),
    abortOnError: false,
  });
}

/** Starts the relay loop and the processors of a context from createWorker. */
export function startWorker(context: INestApplicationContext): Promise<void> {
  return context.get(WorkerRuntime).start();
}
