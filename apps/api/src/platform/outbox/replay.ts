// `make outbox-replay IDS="<event id> ..."`: re-dispatches dead-lettered outbox events
// (spamkt:outbox:dead, relay.ts) after the fix that makes them acceptable. Runs as spa_relay, which
// sees only rows published in the last day; an older row is replayed as spa_migrator (relay.ts
// header). Prints one log line per id (codes only); exits 1 unless every id was replayed.
import { z } from 'zod';
import { Redis } from 'ioredis';
import { loadApiConfig, redisOptions } from '../config/config.module.js';
import { closeOutboxRelay, openOutboxRelay, RELAY_BATCH_MAX } from '../db/index.js';
import { createRelayLogger, OutboxPublisher } from './relay.js';

const logger = createRelayLogger('info');
const ids = z
  .array(z.uuid().transform((id) => id.toLowerCase()))
  .min(1)
  .max(RELAY_BATCH_MAX)
  .safeParse(process.argv.slice(2));
if (!ids.success) {
  logger.error('relay.replay_skipped', { code: 'REPLAY_USAGE' }); // IDS: 1 to 100 event UUIDs
  process.exit(2);
}

const config = loadApiConfig();
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
redis.on('error', () => undefined); // a failed command rejects and fails the replay below
openOutboxRelay();
const publisher = new OutboxPublisher(redis, logger);
try {
  const outcomes = await publisher.replay(ids.data);
  process.exitCode = [...outcomes.values()].every((outcome) => outcome === 'REPLAYED') ? 0 : 1;
} finally {
  await publisher.close();
  redis.disconnect();
  await closeOutboxRelay();
}
