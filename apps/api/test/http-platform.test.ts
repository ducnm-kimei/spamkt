// HTTP platform: request correlation, JSON logs with redaction, and RFC 9457 problem responses.
// A real Nest app from createApp() on an ephemeral loopback port, with probe routes; logs are
// captured from the pino destination. No external calls, no tenant data (probe routes only).
import type { AddressInfo } from 'node:net';
import 'reflect-metadata';
import {
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  InternalServerErrorException,
  Logger,
  Module,
  Param,
  ParseIntPipe,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.module.js';
import { ConfigError, loadApiConfig } from '../src/platform/config/config.module.js';
import {
  createLogger,
  REDACTED,
  redact,
  REQUEST_ID_HEADER,
} from '../src/platform/logger/http-logging.js';

const SECRET = 'sentinel-Secret-9f3b';
const PHONE = '0901234567';
const SQL =
  'duplicate key value violates unique constraint "customers_pkey" SELECT * FROM customers';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

@Controller('probe')
class ProbeController {
  private readonly log = new Logger('Probe');

  @Get('log')
  logged() {
    this.log.log('handler ran');
    this.log.log({ user: { password: SECRET, phone: PHONE, profile: { apiKey: SECRET } } });
    this.log.warn({ headers: { authorization: `Bearer ${SECRET}`, cookie: `sid=${SECRET}` } });
    return { ok: true };
  }

  @Get('int/:n')
  int(@Param('n', ParseIntPipe) n: number) {
    return { n };
  }

  @Get('forbidden')
  forbidden() {
    throw new ForbiddenException(`internal reason ${SECRET}`);
  }

  @Get('conflict')
  conflict() {
    throw new ConflictException({ code: 'SLOT_TAKEN', detail: 'Khung giờ này vừa có người đặt.' });
  }

  @Get('coded-500')
  coded500() {
    throw new InternalServerErrorException({ code: 'PROBE_FAILED', detail: `oops ${SECRET}` });
  }

  @Get('boom')
  boom() {
    throw new Error(`boom ${SECRET}`);
  }

  @Get('sql')
  async sql() {
    await Promise.resolve();
    throw Object.assign(new Error(SQL), { code: '23505', detail: `Key (phone)=(${PHONE})` });
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

const config = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: SECRET, LOG_LEVEL: 'debug' });
const lines: string[] = [];
const logs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
let app: NestExpressApplication;
let baseUrl: string;

beforeAll(async () => {
  const logger = createLogger(config.logLevel, { write: (line: string) => void lines.push(line) });
  app = await createApp(config, logger, [ProbeModule]);
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  lines.length = 0;
});

/** The log lines of one request. */
const linesOf = (requestId: string) => logs().filter((l) => l.requestId === requestId);
const accessLine = (requestId: string) => linesOf(requestId).find((l) => 'durationMs' in l);

describe('request id', () => {
  it('generates a UUID, echoes it and binds it to every log line of the request', async () => {
    const res = await fetch(`${baseUrl}/probe/log`);
    const id = res.headers.get(REQUEST_ID_HEADER) ?? '';
    expect(id).toMatch(UUID);
    const mine = linesOf(id);
    expect(mine.map((l) => l.msg)).toContain('handler ran');
    expect(mine.find((l) => l.msg === 'handler ran')).toMatchObject({ context: 'Probe' });
    expect(accessLine(id)).toMatchObject({
      level: 'info',
      service: 'api',
      req: { method: 'GET', path: '/probe/log' },
      res: { statusCode: 200 },
    });
  });

  it('accepts a sane incoming X-Request-Id', async () => {
    const res = await fetch(`${baseUrl}/probe/log`, { headers: { 'X-Request-Id': 'abc-1.2:3_x' } });
    expect(res.headers.get(REQUEST_ID_HEADER)).toBe('abc-1.2:3_x');
    expect(accessLine('abc-1.2:3_x')).toBeDefined();
  });

  it.each([
    ['spaces', 'a b'],
    ['too long', 'x'.repeat(129)],
    ['injection', 'abc\\"}{"level":"fatal'],
    ['several values', 'a, b'],
  ])('replaces an invalid id (%s)', async (_name, value) => {
    const res = await fetch(`${baseUrl}/healthz`, { headers: { 'X-Request-Id': value } });
    expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID);
  });

  it('replaces a repeated header', async () => {
    const headers = new Headers([
      ['X-Request-Id', 'one'],
      ['X-Request-Id', 'two'],
    ]);
    const res = await fetch(`${baseUrl}/healthz`, { headers });
    expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(UUID);
  });
});

describe('logging', () => {
  it('writes JSON lines only, without secrets, phones, headers, query values or bodies', async () => {
    await fetch(`${baseUrl}/probe/log?phone=${PHONE}&token=${SECRET}`, {
      headers: { Authorization: `Bearer ${SECRET}`, Cookie: `sid=${SECRET}` },
    });
    const body = JSON.stringify({ password: SECRET, phone: PHONE });
    await fetch(`${baseUrl}/probe/boom`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Body': 'x' },
    });
    await fetch(`${baseUrl}/healthz`, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) expect(() => JSON.parse(line) as unknown).not.toThrow();
    const output = lines.join('');
    expect(output).not.toContain(PHONE);
    expect(output).toContain(REDACTED);
    // The only occurrence allowed is the server-side 500 log of /probe/boom (its own message).
    expect(output.replaceAll(`boom ${SECRET}`, '')).not.toContain(SECRET);
    // Header values never appear; header names only where a handler logged them (redacted).
    expect(output).not.toMatch(/Bearer|sid=|x-body|"query"|"headers":\{"(?!authorization)/i);
  });

  it('never serializes the database password of a logged config', () => {
    const out: string[] = [];
    const logger = createLogger('info', { write: (l: string) => void out.push(l) });
    logger.info({ config }, 'config');
    logger.info({
      db: { ...config.database },
      DB_PASSWORD: SECRET,
      nested: [{ secretKey: SECRET }],
    });
    expect(out).toHaveLength(2);
    expect(out.join('')).not.toContain(SECRET);
  });

  it('redacts sensitive keys at any depth of plain objects', () => {
    expect(
      redact({
        a: { Password: 1, accessToken: 2, set_cookie: 3, phoneNumber: 4, ok: [{ secret: 5 }] },
      }),
    ).toEqual({
      a: {
        Password: REDACTED,
        accessToken: REDACTED,
        set_cookie: REDACTED,
        phoneNumber: REDACTED,
        ok: [{ secret: REDACTED }],
      },
    });
  });
});

describe('problem responses', () => {
  const problemOf = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${baseUrl}${path}`, init);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json\b/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toMatch(/\bat \S+:\d+|SELECT|constraint|Error:|Cannot GET|Validation failed/);
    return { res, body: JSON.parse(text) as Record<string, unknown> };
  };

  it.each([
    ['/api/nope?x=1', 404, 'NOT_FOUND', 'Not Found', '/api/nope'],
    ['/probe/int/x', 400, 'BAD_REQUEST', 'Bad Request', '/probe/int/x'],
    ['/probe/forbidden', 403, 'FORBIDDEN', 'Forbidden', '/probe/forbidden'],
    ['/probe/boom', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/boom'],
    ['/probe/sql', 500, 'INTERNAL_ERROR', 'Internal Server Error', '/probe/sql'],
    ['/probe/coded-500', 500, 'PROBE_FAILED', 'Internal Server Error', '/probe/coded-500'],
  ])('%s → %i %s', async (path, status, code, title, instance) => {
    const { res, body } = await problemOf(path, { headers: { 'X-Request-Id': 'req-42' } });
    expect(res.status).toBe(status);
    expect(res.headers.get(REQUEST_ID_HEADER)).toBe('req-42');
    expect(body).toEqual({
      type: 'about:blank',
      title,
      status,
      code,
      instance,
      requestId: 'req-42',
    });
  });

  it('keeps an explicit business code and its client-facing detail', async () => {
    const { res, body } = await problemOf('/probe/conflict');
    expect(res.status).toBe(409);
    expect(body).toMatchObject({ code: 'SLOT_TAKEN', detail: 'Khung giờ này vừa có người đặt.' });
    expect(body.requestId).toBe(res.headers.get(REQUEST_ID_HEADER));
  });

  it('answers malformed JSON (rejected before Nest) as a 400 problem', async () => {
    const { res, body } = await problemOf('/healthz', {
      method: 'POST',
      body: `{"password":"${SECRET}"`,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(400);
    expect(body).toMatchObject({
      code: 'BAD_REQUEST',
      requestId: res.headers.get(REQUEST_ID_HEADER),
    });
  });

  it('logs 5xx with stack and requestId server side; 4xx without an error entry', async () => {
    await fetch(`${baseUrl}/probe/sql`, { headers: { 'X-Request-Id': 'req-500' } });
    const failure = linesOf('req-500').find((l) => l.msg === 'request failed');
    expect(failure).toMatchObject({ level: 'error', code: 'INTERNAL_ERROR' });
    expect((failure?.err as { stack?: string }).stack).toContain(SQL);
    expect(failure?.err).toMatchObject({ type: 'Error', code: '23505' });
    expect(lines.join('')).not.toContain(PHONE); // the driver's `detail` is not logged
    expect(accessLine('req-500')).toMatchObject({ level: 'error', res: { statusCode: 500 } });

    await fetch(`${baseUrl}/probe/forbidden`, { headers: { 'X-Request-Id': 'req-403' } });
    expect(linesOf('req-403').map((l) => l.msg)).not.toContain('request failed');
    expect(accessLine('req-403')).toMatchObject({ level: 'warn', res: { statusCode: 403 } });
  });
});

describe('LOG_LEVEL', () => {
  it('defaults to info and accepts pino levels', () => {
    expect(loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: SECRET }).logLevel).toBe('info');
    expect(
      loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: SECRET, LOG_LEVEL: 'silent' }).logLevel,
    ).toBe('silent');
  });

  it('reports an invalid level with the other invalid variables, without values', () => {
    const env = { NODE_ENV: 'test', DB_PASSWORD: SECRET, DB_PORT: 'x', LOG_LEVEL: SECRET };
    expect(() => loadApiConfig(env)).toThrow(ConfigError);
    try {
      loadApiConfig(env);
    } catch (error) {
      expect((error as ConfigError).invalid).toEqual(['DB_PORT', 'LOG_LEVEL']);
      expect((error as Error).message).not.toContain(SECRET);
    }
  });
});
