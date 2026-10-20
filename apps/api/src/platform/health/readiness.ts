// GET /readyz: public, tenant-free readiness probe. 200 {"status":"ok"} when Postgres answers
// `SELECT 1` as spa_app and Redis answers PING, each within READINESS_TIMEOUT_MS; otherwise a 503
// problem (code NOT_READY) that names neither the dependency nor its error. /healthz (liveness)
// stays in app.module.ts and never touches a dependency.
//
// Every probe is one short-lived connection on a socket this module owns: no pool, no withTenant,
// no tenant context and no table (SELECT 1 reads nothing), no retries. The deadline destroys that
// socket, so a stalled server or a lost packet ends the work instead of leaving it in the
// background. Shutdown (onModuleDestroy, before Nest closes the HTTP server) refuses new probes and
// destroys the open ones, so an in-flight /readyz answers 503 at once and app.close() never waits
// for a deadline. Errors are dropped, not logged: they may quote hosts or server messages.
import { Socket } from 'node:net';
import { Controller, Get, Header, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import {
  type ApiConfig,
  type ApiDatabaseConfig,
  type ApiRedisConfig,
  InjectApiConfig,
} from '../config/config.module.js';
import { AppException } from '../errors/problem.filter.js';

/** Deadline of each probe (they run in parallel): below the 3 s timeout of the Compose/Caddy probes. */
export const READINESS_TIMEOUT_MS = 2_000;

/** RESP array of bulk strings: the Redis wire format of one command. */
const command = (...args: string[]) =>
  `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`;

/** Connects, sends AUTH (if configured) and PING; resolves on +PONG, rejects on any error reply or
 * close (the deadline's destroy included). */
function pingRedis(socket: Socket, { host, port, password }: ApiRedisConfig): Promise<void> {
  const expected = password === undefined ? ['+PONG'] : ['+OK', '+PONG'];
  return new Promise((resolve, reject) => {
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('error', () => undefined); // 'close' follows and rejects
    socket.connect({ host, port }, () => {
      socket.write((password ? command('AUTH', password()) : '') + command('PING'));
    });
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      const lines = buffered.split('\r\n').slice(0, -1); // complete lines only
      if (lines.some((line, i) => i < expected.length && line !== expected[i])) {
        reject(new Error('unexpected Redis reply'));
      } else if (lines.length >= expected.length) {
        resolve();
      }
    });
    socket.once('close', () => reject(new Error('Redis connection closed')));
  });
}

/** Connects as spa_app over `socket`, runs SELECT 1 and says goodbye (Terminate). pg settles
 * every phase (connect, query, end) when the socket is destroyed. */
async function selectOne(socket: Socket, database: ApiDatabaseConfig): Promise<void> {
  const client = new pg.Client({
    ...database,
    stream: () => socket,
    application_name: 'spamkt-readyz',
    statement_timeout: READINESS_TIMEOUT_MS,
  });
  client.on('error', () => undefined); // a late socket error must not become an uncaught 'error'
  await client.connect();
  await client.query('SELECT 1');
  await client.end();
}

@Injectable()
export class ReadinessService implements OnModuleDestroy {
  private readonly open = new Set<Socket>();
  private closing = false;

  constructor(@InjectApiConfig() private readonly config: ApiConfig) {}

  /** Both probes in parallel; true only if both succeed within the deadline. */
  async ready(): Promise<boolean> {
    const { database, redis } = this.config;
    const results = await Promise.all([
      this.probe((socket) => selectOne(socket, database)),
      this.probe((socket) => pingRedis(socket, redis)),
    ]);
    return results.every(Boolean);
  }

  onModuleDestroy(): void {
    this.closing = true;
    for (const socket of this.open) socket.destroy();
  }

  /** Runs one probe on a fresh socket that the deadline and shutdown destroy, and that is always
   * destroyed afterwards. */
  private async probe(run: (socket: Socket) => Promise<void>): Promise<boolean> {
    if (this.closing) return false;
    const socket = new Socket();
    this.open.add(socket);
    const timer = setTimeout(() => socket.destroy(), READINESS_TIMEOUT_MS);
    try {
      await run(socket);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      socket.destroy();
      this.open.delete(socket);
    }
  }
}

export interface Readiness {
  status: 'ok';
}

@Controller()
export class ReadinessController {
  constructor(private readonly readiness: ReadinessService) {}

  @Get('readyz')
  @Header('Cache-Control', 'no-store')
  async check(): Promise<Readiness> {
    if (!(await this.readiness.ready())) throw new AppException(503, 'NOT_READY');
    return { status: 'ok' };
  }
}

@Module({ controllers: [ReadinessController], providers: [ReadinessService] })
export class HealthModule {}
