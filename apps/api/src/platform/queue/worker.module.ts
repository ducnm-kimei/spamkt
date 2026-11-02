// The worker role (APP_ROLE=worker, S0-08c): a Nest application context, no HTTP port. It runs the
// outbox relay loop (spa_relay pool, platform/outbox/relay.ts) and one BullMQ Worker per explicit
// registration, whose jobs run in withTenant as spa_app (jobProcessor). Production registers the
// maintenance queue (auth.token_cleanup, S1-06e); a business module adds its own here when it ships;
// tests pass their own.
// createWorker builds the context; Nest initializes it at creation (DatabaseLifecycle opens the
// spa_app pool) and nothing else runs yet. main() then installs the shutdown hooks and calls
// startWorker(): open the relay, connect Redis, cap every send queue at one active job across all
// processes (BullMQ global concurrency, invariant 6), start the loop and the workers. A failure there
// is a failed startup: main() closes the context, which stops whatever had started. Shutdown
// (onModuleDestroy, before DatabaseLifecycle ends the pool): stop polling and await the batch in
// flight, close the workers (they finish their active jobs), close the queues, disconnect Redis,
// then close the relay pool. `docker stop` (SIGTERM) and Ctrl+C reach it through enableShutdownHooks;
// the global logger module flushes stdout last (one destination shared by every logger here).
import {
  type DynamicModule,
  Inject,
  Injectable,
  type INestApplicationContext,
  Module,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { accountOfQueue, QUEUE_PREFIX, type QueueName } from '@spamkt/shared';
import { type AppLogger, type DestinationStream } from '@spamkt/logger';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import {
  type ApiConfig,
  ApiConfigModule,
  InjectApiConfig,
  redisOptions,
} from '../config/config.module.js';
import { tenantSuspendedSubscription } from '../../modules/auth/tenant-suspension.consumer.js';
import { TOKEN_CLEANUP_HANDLERS } from '../../modules/auth/token-cleanup.job.js';
import { closeOutboxRelay, DatabaseLifecycle, openOutboxRelay } from '../db/index.js';
import { LOGGER, loggerModule, NestLogger } from '../logger/http-logging.js';
import { type EventSubscription, EventSubscriber } from '../outbox/subscriber.js';
import {
  createRelayLogger,
  OutboxPublisher,
  OutboxRelayLoop,
  type RelayAccountOwnership,
  type RelayLoopOptions,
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
  { queue: 'maintenance', handlers: TOKEN_CLEANUP_HANDLERS, concurrency: 1 },
];

/** The pub/sub event subscriptions of the production worker (S1-16m). */
export const WORKER_SUBSCRIPTIONS: readonly EventSubscription[] = [
  tenantSuspendedSubscription as EventSubscription,
];

export interface WorkerOptions {
  readonly registrations: readonly WorkerRegistration[];
  /** Pub/sub subscriptions (default none; production passes WORKER_SUBSCRIPTIONS). */
  readonly subscriptions?: readonly EventSubscription[];
  readonly relay?: RelayLoopOptions;
  /** The relay's send ownership provider (relay.ts, #102). Production has none until
   * channel_accounts ships one: every send job is dead-lettered RELAY_ACCOUNT_UNVERIFIED. */
  readonly accountOwnership?: RelayAccountOwnership;
  /** Where the worker's own log lines go: main()'s destination (shared stdout by default). */
  readonly destination?: DestinationStream;
}
const WORKER_OPTIONS = Symbol('WORKER_OPTIONS');

@Injectable()
export class WorkerRuntime implements OnModuleDestroy {
  private redis: Redis | undefined;
  private publisher: OutboxPublisher | undefined;
  private loop: OutboxRelayLoop | undefined;
  private subscriber: EventSubscriber | undefined;
  private workers: Worker[] = [];
  private readonly logger;
  private readonly jobLogger;

  constructor(
    @InjectApiConfig() private readonly config: ApiConfig,
    @Inject(LOGGER) private readonly appLogger: AppLogger,
    @Inject(WORKER_OPTIONS) private readonly options: WorkerOptions,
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
    // The publisher owns its connection: it recreates one stuck on a publish (relay.ts).
    this.publisher = new OutboxPublisher(connect, logger, options.accountOwnership);
    this.loop = new OutboxRelayLoop(this.publisher, logger, options.relay);
    // Deny by default (relay.ts): the relay here routes every send, whatever this worker consumes.
    // Said once, before the first batch, instead of silently dead-lettering every send.
    if (!options.accountOwnership) {
      logger.warn('worker.ownership_missing', { code: 'RELAY_ACCOUNT_UNVERIFIED' });
    }
    this.loop.start();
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
    for (const registration of options.registrations) {
      const { queue, handlers, options: processorOptions, concurrency = 4 } = registration;
      const processor = jobProcessor(queue, handlers, this.jobLogger, processorOptions);
      const send = accountOfQueue(queue) !== undefined;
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
      const worker = new Worker(queue, processor, {
        // A blocking connection of its own; BullMQ requires maxRetriesPerRequest null for it.
        connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
        prefix: QUEUE_PREFIX,
        concurrency: send ? 1 : concurrency,
      });
      worker.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
      this.workers.push(worker);
    }
    logger.info('worker.started', { count: this.workers.length });
  }

  async onModuleDestroy(): Promise<void> {
    await this.loop?.stop();
    await this.subscriber?.close();
    this.subscriber = undefined;
    const workers = this.workers;
    this.workers = [];
    await Promise.allSettled(workers.map((worker) => worker.close()));
    await this.publisher?.close();
    this.redis?.disconnect(); // every publish has settled: nothing is left to send
    this.loop = this.publisher = this.redis = undefined;
    await closeOutboxRelay();
    this.logger.info('worker.stopped', { count: workers.length });
  }
}

/** DatabaseLifecycle (spa_app pool) first, so it opens before and closes after WorkerRuntime. */
@Module({ providers: [DatabaseLifecycle, WorkerRuntime] })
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
