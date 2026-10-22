// The session child's entrypoint (ADR 0001): importing it does nothing; run as
// `fork(child.ts, [tenantId, channelAccountId])` it only listens for IPC. Config and Redis come at
// `start`, credentials only in that message (never argv or env). Logs carry codes only.
import { scopeId, loadGatewayConfig, type Env } from '../config.js';
import { createGatewayLogger, GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import { isDirectRun } from '../main.js';
import { redisRawClient } from '../channel/raw-consumer.js';
import { connectRedis, redisStreamClient } from '../stream.js';
import { CHILD_EXIT, SessionWorker, type WorkerDeps, type WorkerStore } from './worker.js';

/** The parts of `process` the child uses (tests pass a fake). */
export interface ChildProcess {
  argv: readonly string[];
  send?: ((message: unknown, callback: (err: Error | null) => void) => boolean) | undefined;
  on(event: 'message' | 'disconnect' | 'SIGTERM' | 'SIGINT', fn: (m?: unknown) => void): unknown;
  exit(code: number): never | void;
}

/** Opens the account's Redis from the gateway configuration (password never in a URL, #118). */
export async function openStore(env: Env, log: GatewayLogger): Promise<WorkerStore> {
  const config = loadGatewayConfig(env); // GatewayConfigError: the worker blocks
  const redis = await connectRedis(config.redis, {
    // ioredis reconnects by itself; only the error's stable code is logged (never host or URL).
    onError: ({ code }) =>
      log.warn(GATEWAY_LOG.sessionError, { code: typeof code === 'string' ? code : 'REDIS_ERROR' }),
  });
  return {
    stream: redisStreamClient(redis),
    raw: redisRawClient(redis),
    close: async () => void (await redis.quit().catch(() => redis.disconnect())),
  };
}

/** Wires the worker to `proc`; null (exit `blocked` already asked) when not a valid forked child. */
export function runChild(
  proc: ChildProcess,
  env: Env,
  overrides: Partial<WorkerDeps> = {},
  log: GatewayLogger = createGatewayLogger('info'),
): SessionWorker | null {
  const [tenantId, channelAccountId] = proc.argv.slice(2).map((v) => scopeId.safeParse(v).data);
  const send = proc.send?.bind(proc);
  if (!tenantId || !channelAccountId || !send) {
    log.error(GATEWAY_LOG.sessionExit, { code: 'CHILD_ARGS_INVALID' });
    proc.exit(CHILD_EXIT.blocked);
    return null;
  }
  const scope = { tenantId, channelAccountId };
  const scoped = log.child(scope);
  const worker = new SessionWorker({
    scope,
    post: (message) =>
      new Promise<void>((resolve, reject) => {
        send(message, (err) => (err ? reject(err) : resolve()));
      }),
    exit: (code) => {
      scoped.info(GATEWAY_LOG.sessionExit, { code: `EXIT_${code}` });
      proc.exit(code);
    },
    open: () => openStore(env, scoped),
    onError: (code) => scoped.warn(GATEWAY_LOG.sessionError, { code: code.toUpperCase() }),
    ...overrides,
  });
  proc.on('message', (m) => worker.handle(m));
  // The supervisor is gone (or asks to stop): drain and exit, never run orphaned.
  for (const event of ['disconnect', 'SIGTERM', 'SIGINT'] as const) {
    proc.on(event, () => void worker.stop());
  }
  return worker;
}

if (isDirectRun(process.argv[1], import.meta.url)) runChild(process, process.env);
