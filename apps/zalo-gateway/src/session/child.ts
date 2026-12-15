// The session child's entrypoint (ADR 0001): importing it does nothing; run as
// `fork(child.ts, [tenantId, channelAccountId])` it only listens for IPC. Config and Redis come at
// `start`, credentials only in that message (never argv or env). Logs carry codes only.
import { scopeId, loadChildConfig, type Env } from '../config.js';
import { createGatewayLogger, GATEWAY_LOG, type GatewayLogger } from '../logger.js';
import { isDirectRun } from '../entry.js';
import { redisTrimClient } from '../channel/stream-trim.js';
import { redisRawClient } from '../channel/raw-consumer.js';
import { connectRedis, redisStreamClient } from '../stream.js';
import { CHILD_EXIT, SessionWorker, type WorkerDeps, type WorkerStore } from './worker.js';

export type ChildProcess = Pick<NodeJS.Process, 'argv' | 'send' | 'on' | 'exit'>;

/** A code's first occurrence at once, then one line per window with the count of the rest. */
export function throttled(report: (code: string, count: number) => void, windowMs = 60_000) {
  const counts = new Map<string, number>();
  const flush = (code: string): unknown =>
    setTimeout(() => {
      const count = counts.get(code) ?? 0;
      counts.set(code, 0);
      if (count === 0) return void counts.delete(code); // a quiet window: forgotten
      report(code, count);
      flush(code);
    }, windowMs).unref();
  return (code: string) => {
    const count = counts.get(code);
    counts.set(code, (count ?? -1) + 1);
    if (count !== undefined) return;
    report(code, 1);
    flush(code);
  };
}

/** Opens the account's Redis from the gateway configuration (password never in a URL, #118). */
export async function openStore(env: Env, log: GatewayLogger): Promise<WorkerStore> {
  const config = loadChildConfig(env); // GatewayConfigError: the worker blocks
  const warn = throttled((code, count) => log.warn(GATEWAY_LOG.sessionError, { code, count }));
  const onError = ({ code }: { code?: unknown }) => warn(typeof code === 'string' ? code : 'REDIS');
  const redis = await connectRedis(config.redis, { onError }); // ioredis reports every retry
  return {
    stream: redisStreamClient(redis),
    raw: redisRawClient(redis, log),
    trim: redisTrimClient(redis),
    trimAgeMs: config.streamTrimAgeMs,
    deadPinMaxMs: config.deadPinMaxMs,
    readMedia: async (key) => {
      const value = await redis.getBuffer(key);
      return value === null
        ? null
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    },
    deleteMedia: async (key) => void (await redis.del(key)),
    close: async () => void (await redis.quit().catch(() => redis.disconnect())),
  };
}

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
    post: (message) => new Promise((ok, no) => void send(message, (e) => (e ? no(e) : ok()))),
    exit: (code) => {
      scoped.info(GATEWAY_LOG.sessionExit, { code: `EXIT_${code}` });
      proc.exit(code);
    },
    open: () => openStore(env, scoped),
    onTrimmed: (reason, count) => {
      const fields = { code: reason.toUpperCase(), count };
      if (reason === 'ok') scoped.info(GATEWAY_LOG.streamTrim, fields);
      else scoped.warn(GATEWAY_LOG.streamTrim, fields);
    },
    onError: (code) => scoped.warn(GATEWAY_LOG.sessionError, { code: code.toUpperCase() }),
    ...overrides,
  });
  proc.on('message', (m) => worker.handle(m));
  // The supervisor is gone (or asks to stop): drain and exit, never run orphaned.
  for (const event of ['disconnect', 'SIGTERM', 'SIGINT']) proc.on(event, () => void worker.stop());
  return worker;
}

if (isDirectRun(process.argv[1], import.meta.url)) runChild(process, process.env);
