// TEST ONLY (S11-01c): the gateway's side of a phone lookup without Zalo or a database: the real
// Supervisor (forking the fake-SDK child of smoke-child.ts) and the real LookupServer, over
// accounts the test names. Forked by apps/api/test/channel/phone-lookup.seam.serial.test.ts under
// the development loader; never built (tsconfig.build.json excludes testing/). Inert on import, like
// smoke-child.ts. Env: ZALO_SCRIPTED_SDK_DIR (the fake's control directory), LOOKUP_SEAM_ACCOUNTS
// (JSON [{ tenantId, channelAccountId, scanned }]; an unscanned account has no saved session and
// waits at the QR), REDIS_*. IPC: sends `{ type: 'ready' }` once every scanned account has a live
// session; `{ type: 'stop' }` or a lost parent stops it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { resolveSendLimits } from '../channel/send-limits.js';
import { MAX_ACCOUNTS, scopeId } from '../config.js';
import { isDirectRun } from '../entry.js';
import { createGatewayLogger, GATEWAY_LOG } from '../logger.js';
import { CHILD_EXIT } from '../session/worker.js';
import { LookupServer } from '../supervisor/lookup-server.js';
import { DevQuotaStore } from '../supervisor/quota-store.js';
import { forkChild } from '../supervisor/runtime.js';
import { Supervisor } from '../supervisor/supervisor.js';
import { SMOKE_IMEI } from './smoke-zca.js';

const POLL_MS = 100;
const accountsSchema = z
  .array(z.strictObject({ tenantId: scopeId, channelAccountId: scopeId, scanned: z.boolean() }))
  .min(1)
  .max(MAX_ACCOUNTS);

function parseAccounts(raw: string | undefined) {
  try {
    return accountsSchema.safeParse(JSON.parse(raw ?? '')).data;
  } catch {
    return undefined;
  }
}

async function run(dir: string, accounts: z.infer<typeof accountsSchema>): Promise<void> {
  const env = process.env;
  const log = createGatewayLogger('info');
  const dataDir = mkdtempSync(join(tmpdir(), 'lookup-seam-'));
  const redis = new Redis({
    host: env.REDIS_HOST,
    port: Number(env.REDIS_PORT),
    db: Number(env.REDIS_DB ?? 0),
    ...(env.REDIS_PASSWORD ? { password: env.REDIS_PASSWORD } : {}),
  });
  redis.on('error', () => undefined);
  const scanned = new Set(accounts.filter((a) => a.scanned).map((a) => a.channelAccountId));
  // The invalidation hook is only called once the server below exists (nothing is launched yet).
  const supervisor: Supervisor = new Supervisor({
    accounts: [],
    fork: forkChild(env, dir),
    credentials: {
      load: async (scope) =>
        scanned.has(scope.channelAccountId)
          ? { imei: SMOKE_IMEI, userAgent: 'smoke/1', cookie: [] }
          : null,
      save: async () => undefined,
    },
    quota: new DevQuotaStore(dataDir, resolveSendLimits()),
    log,
    onInvalidated: (scope) => server.invalidate(scope.channelAccountId),
  });
  const server: LookupServer = new LookupServer(redis, supervisor, log, { blockSeconds: 1 });
  const poll: { timer?: NodeJS.Timeout } = {};
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      clearInterval(poll.timer);
      await server.close();
      await supervisor.stop();
      redis.disconnect();
      rmSync(dataDir, { recursive: true, force: true });
      process.exit(0);
    })());
  process.on('message', (message) => {
    if ((message as { type?: unknown } | null)?.type === 'stop') void stop();
  });
  for (const event of ['disconnect', 'SIGTERM', 'SIGINT']) process.on(event, () => void stop());

  await supervisor.reconcile(
    accounts.map(({ tenantId, channelAccountId }) => ({
      tenantId,
      channelAccountId,
      desiredState: 'running' as const,
    })),
  );
  server.setAccounts(accounts.map((a) => a.channelAccountId));
  await server.start();
  if (stopping) return;
  poll.timer = setInterval(() => {
    if ([...scanned].some((id) => !supervisor.session(id))) return;
    clearInterval(poll.timer);
    process.send?.({ type: 'ready' });
  }, POLL_MS);
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  const dir = process.env.ZALO_SCRIPTED_SDK_DIR;
  const accounts = parseAccounts(process.env.LOOKUP_SEAM_ACCOUNTS);
  if (!dir || !accounts || !process.send || process.env.NODE_ENV === 'production') {
    createGatewayLogger('info').error(GATEWAY_LOG.sessionExit, { code: 'SCRIPTED_SDK_REFUSED' });
    process.exit(CHILD_EXIT.blocked);
  }
  await run(dir, accounts);
}
