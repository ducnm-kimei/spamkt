// S2-21a: the supervisor's own session statuses (an end its child could not report) for the core,
// on the account stream `zalo:events:<account>` with the child's writer and record format
// (stream.ts: header, `event_type=status`, payload). The stream is registered first, by the same
// script as the child (raw-consumer.ts), so the core finds an account whose child never started.
import { ZALO_STREAM_INDEX, type SessionStatus } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { redisRawClient } from '../channel/raw-consumer.js';
import type { GatewayLogger } from '../logger.js';
import {
  EventStreamWriter,
  redisStreamClient,
  type StreamClient,
  type StreamScope,
  type StreamWriterOptions,
} from '../stream.js';

export interface StatusStreamClients {
  stream: StreamClient;
  /** Puts the account stream (and its `core` group) in the index; idempotent. */
  register(channelAccountId: string): Promise<void>;
}

type Entry = { writer: EventStreamWriter; registered: Promise<void> };

export class StatusStream {
  readonly #c: StatusStreamClients;
  readonly #options: StreamWriterOptions;
  readonly #writers = new Map<string, Entry>();

  constructor(clients: StatusStreamClients, options: StreamWriterOptions = {}) {
    this.#c = clients;
    this.#options = options;
  }

  /** Resolves once durable; rejects with the writer's error (a failed writer is replaced). */
  async write(account: StreamScope, status: SessionStatus): Promise<void> {
    const id = account.channelAccountId.toLowerCase();
    let entry = this.#writers.get(id);
    if (!entry) {
      const writer = new EventStreamWriter(this.#c.stream, account, this.#options);
      entry = { writer, registered: Promise.try(() => this.#c.register(id)) };
      this.#writers.set(id, entry);
    }
    const { writer, registered } = entry;
    try {
      await registered;
      const event = { type: 'status' as const, ...status };
      await (
        await writer.admit(() => writer.appendEvent(event, null))
      ).written;
    } catch (err) {
      if (this.#writers.get(id) === entry) this.#writers.delete(id); // sticky: the next one is new
      throw err;
    }
  }
}

export function redisStatusStream(redis: Redis, log: Pick<GatewayLogger, 'warn'>): StatusStream {
  const raw = redisRawClient(redis, log);
  return new StatusStream({
    stream: redisStreamClient(redis),
    register: (id) => raw.register(ZALO_STREAM_INDEX, id),
  });
}
