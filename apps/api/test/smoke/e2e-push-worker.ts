// DEV/TEST ONLY (S3-20h, plan D8): the worker of `make e2e-zalo` (scripts/smoke-zalo.sh --e2e).
// smoke-zalo.sh stops this Compose project's dev `worker` and runs this file in its place with
// `docker compose run` of the same service (same dev image, same database / Redis / crypto env,
// ./apps/api mounted at /app/apps/api). It builds the production worker exactly as main() does
// (media, send queues, WORKER_REGISTRATIONS, WORKER_SUBSCRIPTIONS, push) and changes two things
// only, both in memory: a throwaway VAPID key pair (so the push runner does not skip its jobs:
// development has no VAPID settings) and a PushTransport that appends one line per delivery to
// E2E_PUSH_RECORD instead of calling a push service (invariant 10: no network, ever).
// A recorded line is `{ conversationId, kind, endpoint: sha256(endpoint)[0..16], at }`: never the
// payload, the keys or the full endpoint (invariant 7).
// Why no production flag: the transport can only be injected through createWorker's options
// (worker.module.ts), and this file lives under test/, which the runtime image does not contain;
// apps/api/src, compose and deploy stay untouched. Refuses to run unless NODE_ENV=development,
// APP_ROLE=worker and E2E_PUSH_RECORD is an absolute .jsonl file under /zalodata/scripted-zca/e2e/.
// Once the worker runs, `<E2E_PUSH_RECORD>.ready` is written; SIGTERM stops it like the dev worker.
import { createECDH, createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { main } from '../../src/app.module.js';
import type { ApiPushConfig } from '../../src/platform/config/push.js';
import type { PushTransport } from '../../src/modules/push/push-transport.js';
import {
  createWorker,
  WORKER_REGISTRATIONS,
  WORKER_SUBSCRIPTIONS,
} from '../../src/platform/queue/worker.module.js';

const RECORD_DIR = '/zalodata/scripted-zca/e2e/';

function refuse(reason: string): never {
  process.stderr.write(`e2e-push-worker: refused ${reason}\n`);
  process.exit(2);
}

if (process.env.NODE_ENV !== 'development') refuse('NODE_ENV must be development');
if (process.env.APP_ROLE !== 'worker') refuse('APP_ROLE must be worker');
const RECORD = process.env.E2E_PUSH_RECORD?.trim() ?? '';
if (
  !isAbsolute(RECORD) ||
  resolve(RECORD) !== RECORD ||
  !RECORD.startsWith(RECORD_DIR) ||
  dirname(RECORD) + '/' !== RECORD_DIR ||
  !/^[A-Za-z0-9._-]+\.jsonl$/.test(basename(RECORD))
)
  refuse(`E2E_PUSH_RECORD must be an absolute .jsonl file under ${RECORD_DIR}`);

try {
  mkdirSync(RECORD_DIR, { recursive: true });
  writeFileSync(RECORD, '', { mode: 0o600 }); // a fresh, empty record for this run
} catch {
  refuse('cannot create the push record file');
}

// Throwaway P-256 pair: only so the push runner does not skip; the fake transport never uses it.
const ecdh = createECDH('prime256v1');
ecdh.generateKeys();
const publicKey = ecdh.getPublicKey().toString('base64url');
const key = ecdh.getPrivateKey().toString('base64url');
const push: ApiPushConfig = Object.freeze({
  publicKey,
  subject: 'mailto:e2e@spamkt.invalid',
  privateKey: () => key,
});

const transport: PushTransport = async (subscription, payload) => {
  const { kind, id } = JSON.parse(payload) as { kind?: unknown; id?: unknown };
  const endpoint = createHash('sha256').update(subscription.endpoint).digest('hex').slice(0, 16);
  appendFileSync(
    RECORD,
    JSON.stringify({ conversationId: id, kind, endpoint, at: Date.now() }) + '\n',
    { mode: 0o600 },
  );
  return { statusCode: 201 };
};

await main({
  env: process.env,
  buildWorker: (config, logger) =>
    createWorker({ ...config, push }, logger, {
      media: true,
      send: {},
      push: { transport },
      registrations: WORKER_REGISTRATIONS,
      subscriptions: WORKER_SUBSCRIPTIONS,
    }),
});
// main() exits the process itself after a failed start; here the worker runs.
writeFileSync(`${RECORD}.ready`, '', { mode: 0o600 });
process.stdout.write('e2e-push-worker: ready\n');
