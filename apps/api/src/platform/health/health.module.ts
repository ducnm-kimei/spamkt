// Probe routes, both public and tenant-free (they read no tenant data and have no permission):
//   GET /healthz  liveness: the process serves HTTP; touches no dependency.
//   GET /readyz   readiness: 200 {"status":"ok"} when Postgres answers `SELECT 1` as spa_app and
//                 withTenant's pool is not saturated (ping() of platform/db), and Redis answers
//                 PING, each within READINESS_TIMEOUT_MS; otherwise a 503 problem (code NOT_READY)
//                 that names neither the dependency nor its error.
//
// /readyz is for MONITORING ONLY (owner decision 2(a), 20/10): a burst of load that keeps requests
// waiting for the pool for 2 s answers 503, so it must never be used to take the instance out of
// rotation or restart it. Caddy and Compose health checks use /healthz.
//
// One check at a time (single-flight: concurrent requests share it) and its result is reused for
// READINESS_CACHE_MS, so a burst of /readyz costs one Postgres and one Redis connection. The
// Redis probe is one short-lived connection on a socket this module owns, which the deadline
// destroys (no retries, no background work). Shutdown (onModuleDestroy, before Nest closes the HTTP
// server and the pool) refuses new checks, destroys the open socket, aborts an in-flight DB ping
// (closing its connection) and answers a waiting /readyz 503 at once. Errors are dropped, not
// logged: they may quote hosts or server messages. NOT_READY is
// an expected state: it is answered here (not by ProblemFilter, which logs 5xx as errors) and
// access-logged once at warn level.
import { Socket } from 'node:net';
import {
  Controller,
  Get,
  Header,
  Injectable,
  Module,
  type OnModuleDestroy,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type ApiConfig, type ApiRedisConfig, InjectApiConfig } from '../config/config.module.js';
import { ping } from '../db/index.js';
import {
  AppException,
  PROBLEM_CONTENT_TYPE,
  type Problem,
  toProblem,
} from '../errors/problem.filter.js';
import { ProbeStatusDto, ProblemDto } from '../openapi/dto.js';

/** Deadline of each probe (they run in parallel): below the 3 s timeout of the Compose/Caddy probes. */
export const READINESS_TIMEOUT_MS = 2_000;
/** How long a finished check answers /readyz without probing again. */
export const READINESS_CACHE_MS = 1_000;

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

@Injectable()
export class ReadinessService implements OnModuleDestroy {
  private readonly open = new Set<Socket>();
  /** Aborted by onModuleDestroy: ends waiting /readyz calls and an in-flight DB ping. */
  private readonly shutdown = new AbortController();
  private inflight: Promise<boolean> | undefined;
  private last: { ready: boolean; at: number } | undefined;

  constructor(@InjectApiConfig() private readonly config: ApiConfig) {}

  /** The shared (single-flight, briefly cached) check; false once shutdown has begun. */
  async ready(): Promise<boolean> {
    const { signal } = this.shutdown;
    if (signal.aborted) return false;
    if (this.last && performance.now() - this.last.at < READINESS_CACHE_MS) return this.last.ready;
    // A check that rejects counts as not ready; either way the next call may start a new one.
    this.inflight ??= this.check()
      .catch(() => false)
      .then((ready) => {
        this.last = { ready, at: performance.now() };
        return ready;
      })
      .finally(() => (this.inflight = undefined));
    const check = this.inflight;
    // One abort listener per waiting call, removed when the call settles: nothing accumulates.
    return new Promise((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
      void check.then(resolve).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  onModuleDestroy(): void {
    this.shutdown.abort();
    for (const socket of this.open) socket.destroy();
  }

  /** Both probes in parallel; true only if both succeed within the deadline. */
  private async check(): Promise<boolean> {
    const results = await Promise.all([
      ping(READINESS_TIMEOUT_MS, this.shutdown.signal).then(
        () => true,
        () => false,
      ),
      this.probe((socket) => pingRedis(socket, this.config.redis)),
    ]);
    return results.every(Boolean);
  }

  /** Runs one probe on a fresh socket that the deadline and shutdown destroy, and that is always
   * destroyed afterwards. */
  private async probe(run: (socket: Socket) => Promise<void>): Promise<boolean> {
    if (this.shutdown.signal.aborted) return false;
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

export interface ProbeStatus {
  status: 'ok';
}

@ApiTags('health')
@ApiExtraModels(ProblemDto)
@Controller()
export class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  @Get('healthz')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getHealthz', summary: 'Liveness: the process serves HTTP.' })
  @ApiOkResponse({ type: ProbeStatusDto, description: 'Alive.' })
  liveness(): ProbeStatus {
    return { status: 'ok' };
  }

  @Get('readyz')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getReadyz',
    summary: 'Readiness (monitoring only): Postgres and Redis answer.',
  })
  @ApiOkResponse({ type: ProbeStatusDto, description: 'Ready.' })
  @ApiResponse({
    status: 503,
    description: 'Not ready (code NOT_READY); names no dependency.',
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: getSchemaPath(ProblemDto) } } },
  })
  async readyz(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProbeStatus | Problem> {
    if (await this.readiness.ready()) return { status: 'ok' };
    res.status(503).type(PROBLEM_CONTENT_TYPE);
    return toProblem(new AppException(503, 'NOT_READY'), req);
  }
}

@Module({ controllers: [HealthController], providers: [ReadinessService] })
export class HealthModule {}
