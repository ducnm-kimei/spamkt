// S2-19d (D6): a TCP proxy in front of the Compose Valkey, so a test can cut every Redis connection
// that goes through it (the tools container has no Docker socket: the Redis server itself is never
// stopped or restarted from a test). Valkey runs with `appendonly yes`, so a clean restart keeps its
// data; what an outage puts at risk is the clients' reconnect, and that is what `outage` exercises.
// It forwards bytes and never reads, records or logs them (CLAUDE.md invariant 7).
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export interface RedisFaultProxy {
  /** The port it listens on (127.0.0.1); point REDIS_HOST/REDIS_PORT of a client here. */
  readonly port: number;
  /** Destroys every proxied connection, refuses new ones for `ms`, then accepts again. */
  outage(ms: number): Promise<void>;
  /** Client connections open through the proxy right now. */
  connections(): number;
  /** Destroys every connection and stops listening. */
  close(): Promise<void>;
}

const redisTarget = () => ({
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
});

export async function startRedisFaultProxy(target = redisTarget()): Promise<RedisFaultProxy> {
  const pairs = new Map<Socket, Socket>(); // client -> upstream
  let refusing = false;
  const drop = (client: Socket) => {
    const upstream = pairs.get(client);
    pairs.delete(client);
    client.destroy();
    upstream?.destroy();
  };
  const server = createServer((client) => {
    client.on('error', () => drop(client));
    if (refusing) {
      client.destroy(); // a server that is down: the connection never reaches Redis
      return;
    }
    const upstream = connect(target.port, target.host);
    pairs.set(client, upstream);
    upstream.on('error', () => drop(client));
    client.on('close', () => drop(client));
    upstream.on('close', () => drop(client));
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {
    /* Accept errors only affect the connection being accepted. */
  });
  const dropAll = () => {
    for (const client of [...pairs.keys()]) drop(client);
  };
  return {
    port: (server.address() as AddressInfo).port,
    async outage(ms: number) {
      refusing = true;
      dropAll();
      try {
        await sleep(ms);
      } finally {
        refusing = false;
      }
    },
    connections: () => pairs.size,
    async close() {
      refusing = true;
      dropAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
