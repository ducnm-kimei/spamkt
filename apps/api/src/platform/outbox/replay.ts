// `make outbox-replay IDS="[--forget] <event id> ..."`: re-dispatches dead-lettered outbox events
// (spamkt:outbox:dead, relay.ts) after the fix that makes them acceptable, or with --forget only
// removes their entries. Runs as spa_relay, which sees only rows published in the last day (an older
// row: relay.ts header). Reads DB_* / DB_RELAY_* and REDIS_* alone, with production rules whatever
// NODE_ENV says. Logs one line per id and a summary (codes only, never an error text or stack);
// exits 0 when every id was replayed or forgotten, 1 otherwise, 2 on bad usage or configuration.
import { z } from 'zod';
import { Redis } from 'ioredis';
import { loadRedisConfig, processEnv, redisOptions } from '../config/config.module.js';
import { loadAppDatabaseConfig, loadRelayDatabaseConfig } from '../config/database.js';
import { closeOutboxRelay, openOutboxRelay, RELAY_BATCH_MAX } from '../db/index.js';
import { closeDatabase, openDatabase } from '../db/index.js';
import { accountOfTenant } from '../../modules/channel/channel-account.repository.js';
import { createRelayLogger, OutboxPublisher, relayOwnership } from './relay.js';

const logger = createRelayLogger('info');
const args = process.argv.slice(2);
const forget = args[0] === '--forget';
const ids = z
  .array(z.uuid().transform((id) => id.toLowerCase()))
  .min(1)
  .max(RELAY_BATCH_MAX)
  .safeParse(forget ? args.slice(1) : args);
let code = 'REPLAY_USAGE'; // IDS: 1 to 100 event UUIDs
try {
  if (!ids.success) throw new Error(code);
  code = 'REPLAY_CONFIG_INVALID';
  const redis = loadRedisConfig();
  loadRelayDatabaseConfig(processEnv());
  const { password, ...app } = loadAppDatabaseConfig(processEnv());
  code = 'REPLAY_FAILED';
  openOutboxRelay();
  // Replay re-checks send ownership as spa_app like the relay (#102, #114).
  openDatabase(undefined, Object.freeze({ ...app, password: () => password }));
  const publisher = new OutboxPublisher(
    () => new Redis({ ...redisOptions(redis), maxRetriesPerRequest: 1 }),
    logger,
    relayOwnership(accountOfTenant),
  );
  const outcomes = await publisher
    .replay(ids.data, forget)
    .finally(() => Promise.allSettled([publisher.close(), closeOutboxRelay(), closeDatabase()]));
  const done = [...outcomes.values()].filter((o) => o === 'REPLAYED' || o === 'REPLAY_FORGOTTEN');
  code = done.length === ids.data.length ? 'REPLAY_COMPLETE' : 'REPLAY_INCOMPLETE';
  logger.info('relay.replay_done', { code, count: done.length });
  process.exitCode = code === 'REPLAY_COMPLETE' ? 0 : 1;
} catch {
  logger.error('relay.replay_done', { code, count: 0 }); // the error itself is never printed
  process.exitCode = code === 'REPLAY_FAILED' ? 1 : 2;
}
