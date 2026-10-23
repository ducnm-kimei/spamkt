// apps/zalo-gateway: the only workspace allowed to import zca-js (CLAUDE.md invariant 5, ADR 0001).
// The process runs the supervisor (one child process per Zalo account) and, only with
// NODE_ENV=development and ZALO_DEV_HTTP=true, the development QR/test-send page (dev/server.ts).
// Importing this module starts nothing. Run directly, it runs until SIGTERM/SIGINT, then stops the
// children (each drains and flushes) and the dev server within SHUTDOWN_MS; a second signal gives
// up waiting. Exit code: 0 stopped cleanly, 1 a start or stop failure, 78 (EX_CONFIG) an invalid
// configuration. Production has no account source until S2 (DB): it exits 78.
import { flushLogs } from '@spamkt/logger';
import { type Env, GatewayConfigError, loadGatewayConfig } from './config.js';
import { startDevServer } from './dev/server.js';
import { isDirectRun } from './entry.js';
import { createGatewayLogger, GATEWAY_LOG, type GatewayLogger } from './logger.js';
import { createSupervisor } from './supervisor/runtime.js';
import { STOP_FLUSH_MS, STOP_KILL_MS, type Supervisor } from './supervisor/supervisor.js';

export const EXIT = Object.freeze({ ok: 0, failed: 1, config: 78 });
/** The supervisor's own bounds (children, then queued writes) plus the dev server's close. */
export const SHUTDOWN_MS = STOP_KILL_MS + 2 * STOP_FLUSH_MS + 10_000;
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

type GatewaySupervisor = Pick<Supervisor, 'start' | 'stop' | 'view' | 'send'>;
type DevServer = Pick<Awaited<ReturnType<typeof startDevServer>>, 'close'>;
export type GatewayProcess = Pick<NodeJS.Process, 'on' | 'off'>;
export interface GatewayDeps {
  supervisor: (env: Env, o: { log: GatewayLogger }) => GatewaySupervisor;
  devServer: (deps: Parameters<typeof startDevServer>[0]) => Promise<DevServer>;
  log: (level: ReturnType<typeof loadGatewayConfig>['logLevel']) => GatewayLogger;
  shutdownMs: number;
}

/** A stable code for the log: a constant-like `code` (DevServerError, EADDRINUSE) or a fixed one. */
const codeOf = (err: unknown, fallback: string) => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : fallback;
};

/** Runs the gateway until a signal; resolves with the exit code once stopped (logs flushed). */
export async function main(
  env: Env,
  proc: GatewayProcess,
  deps: Partial<GatewayDeps> = {},
): Promise<number> {
  const makeLog = deps.log ?? ((level) => createGatewayLogger(level));
  let log = makeLog('info');
  const requested = Promise.withResolvers<void>();
  const forced = Promise.withResolvers<void>();
  let signals = 0;
  // Listening before anything starts: a signal during the start still stops what has started.
  const onSignal = () => (++signals === 1 ? requested.resolve() : forced.resolve());
  for (const s of SIGNALS) proc.on(s, onSignal);
  // With no account and no dev server nothing else would keep the event loop alive.
  const keepAlive = setInterval(() => undefined, 1 << 30);

  let code: number = EXIT.ok;
  let supervisor: GatewaySupervisor | null = null;
  let dev: DevServer | null = null;
  try {
    const config = loadGatewayConfig(env);
    log = makeLog(config.logLevel);
    supervisor = (deps.supervisor ?? createSupervisor)(env, { log });
    supervisor.start();
    if (config.nodeEnv === 'development' && config.devHttp) {
      dev = await (deps.devServer ?? startDevServer)({ config, supervisor, log });
    }
    log.info(GATEWAY_LOG.started, { count: config.accounts.length });
    await requested.promise;
  } catch (err) {
    if (err instanceof GatewayConfigError) {
      log.error(GATEWAY_LOG.configInvalid, { variables: Object.keys(err.reasons) });
      code = EXIT.config;
    } else {
      log.error(GATEWAY_LOG.startFailed, { code: codeOf(err, 'START_FAILED') });
      code = EXIT.failed;
    }
  }

  const started = performance.now();
  const [sup, server] = [supervisor, dev];
  const stopping = (async () => {
    await sup?.stop(); // children drain and flush first; the dev page keeps answering meanwhile
    await server?.close();
  })().then(
    () => 'STOPPED',
    () => 'STOP_FAILED',
  );
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    stopping,
    new Promise<string>(
      (r) => (timer = setTimeout(r, deps.shutdownMs ?? SHUTDOWN_MS, 'STOP_TIMEOUT')),
    ),
    forced.promise.then(() => 'STOP_FORCED'),
  ]);
  clearTimeout(timer);
  clearInterval(keepAlive);
  for (const s of SIGNALS) proc.off(s, onSignal);
  if (outcome !== 'STOPPED' && code === EXIT.ok) code = EXIT.failed;
  const durationMs = Math.round(performance.now() - started);
  log[outcome === 'STOPPED' ? 'info' : 'error'](GATEWAY_LOG.stopped, { code: outcome, durationMs });
  await flushLogs(log);
  return code;
}

// Run only when executed directly (`node dist/main.js`), so importing has no side effects. The exit
// is explicit: after a timed-out stop, a child's IPC channel would keep the process alive.
if (isDirectRun(process.argv[1], import.meta.url)) {
  process.exit(await main(process.env, process));
}
