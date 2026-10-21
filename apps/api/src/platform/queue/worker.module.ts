// The worker role (APP_ROLE=worker, S0-08c): a Nest application context, no HTTP port. It runs the
// outbox relay loop (spa_relay pool, platform/outbox/relay.ts) and one BullMQ Worker per explicit
// registration, whose jobs run in withTenant as spa_app (jobProcessor). Production registers no
// processor yet: a business module adds its own here when it ships (S1+); tests pass their own.
// Startup (onApplicationBootstrap, after DatabaseLifecycle opened the spa_app pool): open the relay,
// connect Redis, start the loop and the workers. Shutdown (onModuleDestroy, before DatabaseLifecycle
// ends the pool): stop polling and await the batch in flight, close the workers (they finish their
// active jobs), close the queues, disconnect Redis, then close the relay pool. `docker stop` (SIGTERM)
// and Ctrl+C reach it through enableShutdownHooks (main() in app.module.ts).
import {
  type DynamicModule,
  Inject,
  Injectable,
  type INestApplicationContext,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { accountOfQueue, QUEUE_PREFIX, type QueueName } from '@spamkt/shared';
import { type AppLogger, type DestinationStream, flushLogs } from '@spamkt/logger';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import {
  type ApiConfig,
  ApiConfigModule,
  InjectApiConfig,
  redisOptions,
} from '../config/config.module.js';
import { closeOutboxRelay, DatabaseLifecycle, openOutboxRelay } from '../db/index.js';
import { LOGGER, loggerModule, NestLogger } from '../logger/http-logging.js';
import {
  createRelayLogger,
  OutboxPublisher,
  OutboxRelayLoop,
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
  /** Parallel jobs on a shared queue (default 4); a send queue is always serial (invariant 6). */
  readonly concurrency?: number;
}

/** The processors of the production worker: none until a business module ships one. */
export const WORKER_REGISTRATIONS: readonly WorkerRegistration[] = [];

export interface WorkerOptions {
  readonly registrations: readonly WorkerRegistration[];
  readonly relay?: RelayLoopOptions;
  /** Where the worker's own log lines go (stdout by default; tests capture them). */
  readonly destination?: DestinationStream;
}
const WORKER_OPTIONS = Symbol('WORKER_OPTIONS');

@Injectable()
export class WorkerRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  private redis: Redis | undefined;
  private publisher: OutboxPublisher | undefined;
  private loop: OutboxRelayLoop | undefined;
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

  onApplicationBootstrap(): void {
    const { config, logger, options } = this;
    openOutboxRelay(this.appLogger);
    // Fails fast instead of queueing while Redis is down: the batch stops, its rows stay pending.
    const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
    redis.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
    this.redis = redis;
    this.publisher = new OutboxPublisher(redis, logger);
    this.loop = new OutboxRelayLoop(this.publisher, logger, options.relay);
    this.loop.start();
    for (const registration of options.registrations) {
      const { queue, handlers, options: processorOptions, concurrency = 4 } = registration;
      const worker = new Worker(
        queue,
        jobProcessor(queue, handlers, this.jobLogger, processorOptions),
        {
          // A blocking connection of its own; BullMQ requires maxRetriesPerRequest null for it.
          connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
          prefix: QUEUE_PREFIX,
          concurrency: accountOfQueue(queue) ? 1 : concurrency,
        },
      );
      worker.on('error', (error: unknown) => logger.warn('redis.error', { err: error }));
      this.workers.push(worker);
    }
    logger.info('worker.started', { count: this.workers.length });
  }

  async onModuleDestroy(): Promise<void> {
    await this.loop?.stop();
    const workers = this.workers;
    this.workers = [];
    await Promise.allSettled(workers.map((worker) => worker.close()));
    await this.publisher?.close();
    this.redis?.disconnect(); // every publish has settled: nothing is left to send
    this.loop = this.publisher = this.redis = undefined;
    await closeOutboxRelay();
    this.logger.info('worker.stopped', { count: workers.length });
    // Buffered stdout: a signal re-raised after close would drop these lines.
    for (const logger of [this.logger, this.jobLogger]) flushLogs(logger as never);
  }
}

/** DatabaseLifecycle (spa_app pool) first, so it opens before and closes after WorkerRuntime. */
@Module({ providers: [DatabaseLifecycle, WorkerRuntime] })
export class WorkerModule {}

/** Builds the worker's application context (not initialized: main() calls init()). */
export function createWorker(
  config: ApiConfig,
  logger: AppLogger,
  options: WorkerOptions = { registrations: WORKER_REGISTRATIONS },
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
