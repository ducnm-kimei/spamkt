// S2-19d (D7): the worker role (core stream ingest + outbox relay) in a child process that a soak
// test can SIGKILL mid-stream. Same loader as worker-relay.serial.test.ts (TypeScript source through
// SWC, cwd apps/api). Its Redis is the fault proxy (redis-fault-proxy.ts), so an outage reaches it.
// Its stdout is read only to see `worker.started`; nothing it prints is echoed or stored, except the
// fixed `msg`/`code` vocabulary of its JSON log lines, kept for a startup failure's error message.
import { type ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const API_DIR = fileURLToPath(new URL('../..', import.meta.url));
const FLAGS = ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register'];
// Production wiring (createWorker + startWorker) with test-owned stream keys and no BullMQ
// processors: what runs is CoreStreamConsumer + createIngestProcessor + the relay loop.
const SCRIPT = `
  import { createLogger } from '@spamkt/logger';
  import { loadApiConfig } from './src/platform/config/config.module.ts';
  import { createWorker, startWorker } from './src/platform/queue/worker.module.ts';
  const config = loadApiConfig(process.env);
  const ingestKeys = JSON.parse(process.env.SOAK_INGEST_KEYS);
  const app = await createWorker(config, createLogger(config.logLevel), {
    registrations: [],
    ingestKeys,
    relay: { idleMs: 50 },
  });
  await startWorker(app);
`;
const READY_MS = 60_000; // SWC compiles the worker's module graph on each start
const MAX_LINE = 64 * 1024;

export interface IngestWorker {
  readonly child: ChildProcess;
  /** Resolves on `worker.started`; rejects if the child exits (or is killed) first. */
  readonly ready: Promise<void>;
  /** SIGKILL (no shutdown hook runs, like a crash or an OOM kill), then waits for its exit. */
  kill(): Promise<void>;
}

export function spawnIngestWorker(input: {
  redisPort: number;
  indexKey: string;
  deadLetterKey: string;
  env?: Record<string, string | undefined>;
}): IngestWorker {
  const child = spawn(process.execPath, [...FLAGS, '--input-type=module', '-e', SCRIPT], {
    cwd: API_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      APP_ROLE: 'worker',
      LOG_LEVEL: 'info',
      ...input.env,
      // Always through the proxy, whatever `env` says.
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: String(input.redisPort),
      SOAK_INGEST_KEYS: JSON.stringify({
        indexKey: input.indexKey,
        deadLetterKey: input.deadLetterKey,
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  const seen: string[] = []; // last log `msg`/`code` values only
  let partial = '';
  let started!: () => void;
  let failed!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    started = resolve;
    failed = reject;
  });
  ready.catch(() => {
    /* A caller that kills before ready does not await it. */
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    partial += chunk.toString();
    const lines = partial.split('\n');
    partial = (lines.pop() ?? '').slice(-MAX_LINE);
    for (const line of lines) {
      const msg = /"msg":"([A-Za-z0-9_. -]{1,64})"/.exec(line)?.[1];
      const code = /"code":"([A-Za-z0-9_]{1,64})"/.exec(line)?.[1];
      if (msg) seen.push(code ? `${msg}:${code}` : msg);
      if (seen.length > 20) seen.shift();
      if (msg === 'worker.started') started();
    }
  });
  child.stderr?.resume(); // drained so the child never blocks on a full pipe; never read
  const timer = setTimeout(
    () => failed(new Error(`INGEST_WORKER_NOT_READY after ${READY_MS} ms: ${seen.join(', ')}`)),
    READY_MS,
  );
  timer.unref();
  void ready.then(
    () => clearTimeout(timer),
    () => clearTimeout(timer),
  );
  child.once('exit', (code, signal) =>
    failed(new Error(`INGEST_WORKER_EXITED code=${code} signal=${signal}: ${seen.join(', ')}`)),
  );
  child.once('error', (error) => failed(error));
  return {
    child,
    ready,
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}
