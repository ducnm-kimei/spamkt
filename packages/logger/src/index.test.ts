// The allowlist logger: every leak example from the S0-04b reviews (#31, #34) as a table. A line may
// only hold declared keys and a LOG message; no sentinel value may appear; nothing throws or blocks.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import * as byPackageName from '@spamkt/logger';
import * as source from './index.ts';
import {
  buildFields,
  createLogger,
  errorFields,
  type FieldSpec,
  flushLogs,
  isValidRequestId,
  LOG,
  LOG_CONFIG_REASONS,
  LOG_DISPATCH_OUTCOMES,
  LOG_EVENTS,
  type LogFields,
  type LogSpec,
  UNMATCHED_ROUTE,
} from './index.ts';

const PHONE = '0901234567';
const SECRET = 'sentinel-Secret-9f3b';

/** A pino destination collecting the JSON log lines. */
const capture = () => {
  const lines: string[] = [];
  return { lines, write: (line: string) => void lines.push(line) };
};

const LINE_KEYS = new Set([
  ...['level', 'time', 'msg', 'service', 'droppedFields'],
  ...['requestId', 'tenantId', 'userId', 'route', 'method', 'statusCode', 'durationMs', 'code'],
  ...['context', 'event', 'port', 'count', 'variables', 'reasons', 'err'],
  ...['outcome', 'reused'],
]);
const ERR_KEYS = new Set(['errorType', 'code', 'causes']);
/** Stack or frame text: a `stack` key, an `at ` line or a path:line:col location. */
const STACK_TEXT = /"stack"|\bat [\w$.<>/ ]|\/(?:app|repo)\/|node:internal|\.[cm]?[jt]sx?:\d+/;

/** Asserts the allowlist shape of every line; returns them parsed. */
const checked = (lines: string[]) =>
  lines.map((text) => {
    const line = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(line).filter((k) => !LINE_KEYS.has(k))).toEqual([]);
    expect(Object.values(LOG)).toContain(line.msg);
    const err = (line.err ?? {}) as Record<string, unknown>;
    expect(Object.keys(err).filter((k) => !ERR_KEYS.has(k))).toEqual([]);
    expect(text).not.toMatch(STACK_TEXT);
    return line;
  });

describe('@spamkt/logger', () => {
  it('resolves its package name to the source module', () => {
    expect(byPackageName).toBe(source);
  });

  const cyclic: Record<string, unknown> = { password: SECRET };
  for (let i = 0; i < 12; i++) cyclic[`r${i}`] = cyclic;
  const drizzleLike = Object.assign(
    new Error(`Failed query: select $1\nparams: lan@spa.vn,${PHONE},Nguyen Van A`),
    { query: 'select $1', params: ['lan@spa.vn', PHONE] },
  );
  const pgCause = Object.assign(new Error('invalid input syntax for type uuid: "lan@spa.vn"'), {
    code: '22P02',
    detail: `Key (phone)=(${PHONE})`,
  });
  const presigned = `https://s3.vn/tenants/x/photo.jpg?X-Amz-Signature=SIGSENTINEL&p=${PHONE}`;
  const dsn = 'postgres://spa_app:DSNPASS@db:5432/spamkt';
  const hostile = new Proxy(
    {},
    {
      get: () => `${PHONE} ${SECRET}`, // every read: free text, never a valid field
      ownKeys: () => {
        throw new Error(SECRET);
      },
    },
  );
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  // Any sentinel in a line is a leak: phones, secrets, emails, names, URLs, DSNs, SQL and params.
  const SENTINELS = [PHONE, SECRET, 'lan@spa.vn', 'Nguyen Van A', 'SIGSENTINEL', 'DSNPASS'];
  const LEAK = new RegExp(`${SENTINELS.join('|')}|COOKIE|params|Failed query|invalid input`, 'i');
  const err = (message: string) => new Error(message);
  const failed = (e: unknown): LogFields => ({ err: e });
  type Call = (log: ReturnType<typeof createLogger>) => void;

  it.each<[string, Call]>([
    ['phone in an error message', (l) => l.error(LOG.requestFailed, failed(err(`to ${PHONE}`)))],
    [
      'phone written into the stack',
      (l) => l.error(LOG.requestFailed, failed({ stack: `E: ${PHONE}\n  at /a/${PHONE}:1:1 x` })),
    ],
    [
      'undeclared keys',
      (l) => l.info(LOG.listening, { password: SECRET, token: SECRET, phone: PHONE } as LogFields),
    ],
    ['fields first, free text', (l) => l.write('info', { port: 1 }, `call ${PHONE}`)],
    ['free text only', (l) => l.write('error', `${PHONE} failed`, `stack ${SECRET}`)],
    [
      'free text in declared fields',
      (l) =>
        l.info(LOG.listening, {
          ...{ code: PHONE, route: `/c/${PHONE}`, context: `a ${SECRET}`, method: SECRET },
          ...{ tenantId: PHONE, variables: [`${PHONE}`, 'lan@spa.vn'], event: SECRET as never },
        }),
    ],
    [
      'presigned URL and DSN',
      (l) =>
        l.warn(LOG.listening, {
          ...{ url: presigned, connectionString: dsn },
          err: err(`GET ${presigned} via ${dsn}`),
        } as LogFields),
    ],
    [
      'Drizzle message with params, pg cause',
      (l) => l.error(LOG.requestFailed, failed(Object.assign(drizzleLike, { cause: pgCause }))),
    ],
    [
      'cookie header',
      (l) => l.info(LOG.listening, { headers: { cookie: 'zpsid=COOKIE' } } as LogFields),
    ],
    [
      'plain object thrown',
      (l) => l.error(LOG.requestFailed, failed({ message: SECRET, config: { url: presigned } })),
    ],
    ['thrown string', (l) => l.error(LOG.requestFailed, failed(`zpsid=COOKIE ${PHONE}`))],
    ['cyclic object', (l) => l.info(LOG.listening, cyclic as LogFields)],
    [
      'cyclic cause',
      (l) => l.error(LOG.requestFailed, failed(new Error('c', { cause: { cause: cyclic } }))),
    ],
    [
      'BigInt values',
      (l) => l.info(LOG.listening, { count: 10n, port: 1n, to: 84901234567n } as never),
    ],
    ['hostile Proxy', (l) => l.info(LOG.listening, hostile)],
    ['hostile Proxy as err', (l) => l.error(LOG.requestFailed, failed(hostile))],
    ['revoked Proxy', (l) => l.error(LOG.requestFailed, revocable.proxy)],
    ['1 MB message', (l) => l.error(LOG.requestFailed, failed(err(`${PHONE} `.repeat(100_000))))],
    [
      'error(err.message, err.stack)',
      (l) => l.write('error', drizzleLike.message, drizzleLike.stack),
    ],
    [
      'child bindings',
      (l) => l.child({ requestId: `${PHONE} x`, tenantId: PHONE }).info(LOG.listening),
    ],
  ])('%s: no sentinel reaches the log, nothing throws', (_name, call) => {
    const own = capture();
    const logger = createLogger('trace', own);
    const started = Date.now();
    expect(() => call(logger)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000); // no deep walk: only declared keys are read
    expect(own.lines).toHaveLength(1);
    expect(own.lines.join('')).not.toMatch(LEAK);
    checked(own.lines);
  });

  it('counts dropped fields and keeps the valid declared ones', () => {
    const tenantId = randomUUID();
    const fields = { tenantId, statusCode: 200, durationMs: 1.6, phone: PHONE, port: -1, x: 1 };
    expect(buildFields(fields)).toEqual({
      ...{ tenantId, statusCode: 200, durationMs: 2 },
      droppedFields: 3,
    });
    const valid = { code: '23505', route: '/c/:id', method: 'GET', variables: ['DB_HOST'] };
    expect(buildFields(valid)).toEqual(valid);
    expect(buildFields({ event: undefined, err: undefined })).toEqual({}); // absent, not dropped
  });

  it('keeps an error as type, stable code and bounded cause types/codes only', () => {
    class UpstreamError extends Error {
      code = 'ECONNRESET';
    }
    const fields = errorFields(new UpstreamError(`call ${PHONE}`, { cause: pgCause }));
    expect(fields).toMatchObject({
      errorType: 'UpstreamError',
      code: 'ECONNRESET',
      causes: [{ errorType: 'Error', code: '22P02' }],
    });
    expect(JSON.stringify(fields)).not.toMatch(LEAK);
    expect(Object.keys(fields)).not.toContain('stack');
    let deep: unknown = 'root';
    for (let i = 0; i < 10; i++) deep = new Error(`level ${i}`, { cause: deep });
    expect(errorFields(deep).causes).toHaveLength(4);
  });

  it('binds child fields, honours the level and names the service', () => {
    const own = capture();
    const logger = createLogger('info', own, 'zalo-gateway');
    const requestId = randomUUID();
    logger.debug(LOG.listening);
    logger.child({ requestId }).info(LOG.listening, { port: 3000 });
    expect(checked(own.lines)).toMatchObject([
      { level: 'info', service: 'zalo-gateway', requestId, port: 3000, msg: 'listening' },
    ]);
    expect(() => createLogger('info', own, `svc ${PHONE}`)).toThrow('invalid service name');
  });

  // Regression tests for the review of #37.
  it('keeps the bound child fields over per-line ones and counts the duplicate', () => {
    const own = capture();
    const [a, b, requestId] = [randomUUID(), randomUUID(), randomUUID()];
    const child = createLogger('info', own).child({ tenantId: a, requestId });
    child.info(LOG.listening, { tenantId: b });
    child.info(LOG.listening, { tenantId: b, requestId: randomUUID(), userId: b, port: 1 });
    child.info(LOG.listening, { tenantId: undefined, port: 2 });
    expect(checked(own.lines)).toEqual([
      expect.objectContaining({ tenantId: a, requestId, droppedFields: 1 }),
      expect.objectContaining({ tenantId: a, requestId, userId: b, port: 1, droppedFields: 2 }),
      expect.not.objectContaining({ droppedFields: expect.anything() as unknown }),
    ]);
    expect(JSON.parse(own.lines[2] as string)).toMatchObject({ tenantId: a, port: 2 });
  });

  it.each([null, 'text', 42, true, Symbol('s')])('stops the cause chain at %s', (cause) => {
    expect(errorFields(new Error('x', { cause })).causes).toBeUndefined();
    const inner = new Error('y', { cause });
    expect(errorFields(new Error('x', { cause: inner })).causes).toEqual([
      { errorType: 'Error', code: undefined },
    ]);
  });

  it.each([
    '/customers/090.123.4567',
    '/customers/090-123-4567',
    '/customers/090 123 4567',
    '/c/0901-234-567',
    `/c/${PHONE}`,
    '/customers/123',
    '/c/09/01/23/45/67',
    '/c/:a09:b01:c23',
    '/c/:a0901234567',
    '/c/:id?',
    '/s/*',
    '/c{/:id',
    '/c}/:id{',
    '/customers/:id/../x',
    'customers/:id',
    '/c?phone=1',
    '<other>',
  ])('route %s is not a pattern: dropped', (route) => {
    expect(buildFields({ route })).toEqual({ droppedFields: 1 });
  });

  it.each([
    '/',
    '/healthz',
    '/customers/:id',
    '/tenant_users/:user_id/roles',
    '/s/*path',
    '/{*splat}',
    '/c{/:id}',
    '/api/v1/s3/:key',
    '/customers/42',
    UNMATCHED_ROUTE,
  ])('route %s is a pattern: kept', (route) => {
    expect(buildFields({ route })).toEqual({ route });
  });

  it('accepts only a UUID as requestId', () => {
    for (const requestId of [PHONE, '84901234567', 'req-1', `${randomUUID()}x`, '']) {
      expect(isValidRequestId(requestId)).toBe(false);
      expect(buildFields({ requestId })).toEqual({ droppedFields: 1 });
    }
    const requestId = randomUUID();
    expect(isValidRequestId(requestId)).toBe(true);
    expect(isValidRequestId('01890a5d-ac96-774b-bcce-b302099a8057')).toBe(true); // v7
    expect(buildFields({ requestId })).toEqual({ requestId });
  });

  it('never logs a stack, even with frame-shaped /app/ lines in the message', () => {
    const e = new Error(
      'boom\n    at x (/app/0901-234-567/lan@spa.vn:1:1)\n    at y (/app/dist/main.js:1:1)',
    );
    e.message = `wrapped: ${e.message}`;
    e.stack = `${String(e.stack)}\n    at z (/app/a b/c.js:1:1)\n    at f (/app/x.js:12:34)`;
    const own = capture();
    const logger = createLogger('info', own);
    logger.error(LOG.requestFailed, { err: e });
    logger.error(LOG.requestFailed, e);
    logger.error(LOG.requestFailed, { err: new Error('x', { cause: e }) });
    logger.error(LOG.requestFailed, { err: { stack: 'E\n    at f (/app/x.js:12:34)' } });
    checked(own.lines);
    expect(own.lines.join('')).not.toMatch(/0901|lan@|a b|boom|wrapped/);
    expect(errorFields(e)).toEqual({ errorType: 'Error', code: undefined, causes: undefined });
  });

  it('drops out-of-range numbers: an id or phone stored as a number', () => {
    for (const count of [84_901_234_567, 901_234_567, 1_000_001, -1, 1.5, Number.NaN]) {
      expect(buildFields({ count })).toEqual({ droppedFields: 1 });
    }
    for (const durationMs of [901_234_567, 86_400_001, Infinity, -1, Number.NaN]) {
      expect(buildFields({ durationMs })).toEqual({ droppedFields: 1 });
    }
    expect(buildFields({ count: 1_000_000, durationMs: 86_400_000 })).toEqual({
      count: 1_000_000,
      durationMs: 86_400_000,
    });
  });

  it('rejects codes with more than 4 digits or digit groups but keeps SQLSTATEs', () => {
    for (const code of [
      ...['A0901234567', 'E84901234567', `X${'A'.repeat(40)}`, 'P0901_234_567', 'TEL_090_123_4567'],
      ...['A0901B234C567', 'P0901X234X567', 'E12345', 'AB12C3D4E5', '235050'],
      ...[901_234_567, 100_000, -100_000, 1.5, Number.NaN],
    ]) {
      expect(buildFields({ code })).toEqual({ droppedFields: 1 });
    }
    for (const code of ['23505', '22P02', 'ECONNRESET', 'TX_ABORTED', 'HTTP_404', 'E1234X']) {
      expect(buildFields({ code })).toEqual({ code });
    }
  });

  it('keeps numeric codes (zca-js, HTTP clients) in -99999..99999', () => {
    for (const code of [-1, 0, 1003, 99_999, -99_999]) {
      expect(buildFields({ code })).toEqual({ code });
    }
    const zalo = Object.assign(new Error(`send to ${PHONE}`), { code: 1003 });
    expect(errorFields(new Error('x', { cause: zalo }))).toMatchObject({
      causes: [{ errorType: 'Error', code: 1003 }],
    });
  });

  it('logs an Error given as the fields argument as err', () => {
    const own = capture();
    const logger = createLogger('info', own);
    const pgError = Object.assign(new Error(`dup ${PHONE}`), { code: '23505', detail: PHONE });
    logger.error(LOG.requestFailed, pgError);
    logger.write('error', pgError);
    logger.error(LOG.requestFailed, { stack: 'E\n    at f (/app/x.js:1:2)' } as never);
    const lines = checked(own.lines);
    expect(own.lines.join('')).not.toMatch(LEAK);
    expect(lines.map((l) => l.droppedFields)).toEqual([undefined, undefined, undefined]);
    expect(lines.map((l) => l.err)).toMatchObject([
      { errorType: 'Error', code: '23505' },
      { errorType: 'Error', code: '23505' },
      { errorType: 'Object' },
    ]);
    expect(own.lines.join('')).not.toMatch(STACK_TEXT);
  });

  it('does not expose the raw pino instance, and flushLogs still writes', async () => {
    const logger = createLogger('info', capture());
    expect(Object.keys(logger)).not.toContain('pino');
    expect((logger as unknown as Record<string, unknown>).pino).toBeUndefined();
    const pinoLike = (v: unknown) => typeof v === 'object' && v !== null && 'isLevelEnabled' in v;
    expect(Object.values(logger).filter(pinoLike)).toEqual([]);
    await expect(flushLogs(logger)).resolves.toBeUndefined();
    await expect(flushLogs(logger.child({ requestId: randomUUID() }))).resolves.toBeUndefined();
  });

  // #107: the async stdout stream hands a line to the thread pool, and flushSync() skips it; a
  // process ending right after (SIGTERM re-raised by Nest) lost its last line.
  /** A SonicBoom-like stream whose writes complete when `complete()` is called. */
  const slowStream = () => {
    const lines: string[] = [];
    const pending: string[] = [];
    const stream = Object.assign(new EventEmitter(), {
      _writing: false,
      synced: [] as string[],
      write(line: string) {
        pending.push(line);
        stream._writing = true;
      },
      flushSync: () => void stream.synced.push(...pending.splice(0)),
      complete() {
        lines.push(...pending.splice(0));
        stream._writing = false;
        stream.emit('drain');
      },
    });
    return { lines, stream };
  };

  it('flushLogs waits for the write in flight before the synchronous flush', async () => {
    const { lines, stream } = slowStream();
    const logger = createLogger('info', stream);
    logger.info(LOG.listening, { port: 1 });
    let flushed = false;
    const flushing = flushLogs(logger).then(() => (flushed = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(flushed).toBe(false); // still in flight: not reported as written
    stream.complete();
    await flushing;
    expect(lines).toHaveLength(1);
    expect(stream.synced).toEqual([]); // nothing written twice or out of order
  });

  it('flushLogs gives up on a write that never completes, after its timeout', async () => {
    const { stream } = slowStream();
    const logger = createLogger('info', stream);
    logger.info(LOG.listening, { port: 1 });
    const started = Date.now();
    await expect(flushLogs(logger, 100)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(stream.synced).toHaveLength(1); // then writes it out synchronously anyway
    expect(stream.listenerCount('drain') + stream.listenerCount('error')).toBe(0);
  });

  it('after flushLogs, every line of a real async pino destination is on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'logger-'));
    const fd = openSync(join(dir, 'out.log'), 'w');
    try {
      const logger = createLogger('info', pino.destination({ dest: fd, sync: false }));
      for (let port = 1; port <= 50; port++) logger.info(LOG.listening, { port });
      await flushLogs(logger);
      const written = readFileSync(join(dir, 'out.log'), 'utf8').split('\n').filter(Boolean);
      expect(written).toHaveLength(50);
      expect(JSON.parse(written.at(-1) as string)).toMatchObject({ port: 50 });
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('service constants allow booleans and a validated fallback rule', () => {
    const out = capture();
    const spec = {
      service: 'svc',
      messages: ['synced'],
      fields: {
        complete: { oneOf: [true, false] },
        code: { oneOf: ['not_connected'], fallback: 'code' },
      },
    } as const;
    const log = createLogger('info', out, spec);
    log.info('synced', { complete: false, code: 'not_connected' });
    log.info('synced', { complete: true, code: 'DB_FAILED' });
    log.info('synced', { complete: 'phone', code: '+84912345678' } as never);
    const lines = out.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ complete: false, code: 'not_connected' });
    expect(lines[1]).toMatchObject({ complete: true, code: 'DB_FAILED' });
    expect(lines[2]).toMatchObject({ droppedFields: 2 });
    expect(out.lines.join('')).not.toContain('+84912345678');
    expect(() =>
      createLogger('info', capture(), {
        ...spec,
        fields: { code: { oneOf: [], fallback: 'constructor' } },
      } as never),
    ).toThrow('invalid field spec');
  });

  it('a service spec accepts only own rule names and well-formed shapes', () => {
    const spec = (field: unknown) =>
      ({ service: 'svc', messages: [], fields: { state: field as FieldSpec } }) as const;
    // Inherited Object.prototype members are not rules: Object(raw) would log the raw value.
    for (const bad of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'phone'])
      expect(() => createLogger('info', capture(), spec(bad))).toThrow('invalid field spec');
    for (const bad of [null, {}, { int: [5, 1] }, { int: [0, 1.5] }, { int: [0, 900_000_000] }])
      expect(() => createLogger('info', capture(), spec(bad))).toThrow('invalid field spec');
    expect(() => createLogger('info', capture(), spec({ oneOf: [{}] }))).toThrow();
    expect(() => createLogger('info', capture(), spec('code'))).not.toThrow();
  });

  it('a service spec cannot declare a key the logger writes itself', () => {
    for (const name of ['service', 'level', 'time', 'msg', 'droppedFields', 'pid', 'hostname']) {
      const spec = { service: 'svc', messages: ['m'], fields: { [name]: 'code' } } as const;
      expect(() => createLogger('info', capture(), spec)).toThrow('invalid field name');
    }
  });

  it('drops credential and identifier keys and refuses them as spec fields (#194)', () => {
    const secrets = {
      ...{
        password: SECRET,
        password_hash: '$argon2id$v=19$x',
        passwordHash: SECRET,
        token: SECRET,
      },
      ...{ accessToken: SECRET, refreshToken: SECRET, phone_e164: '+84901234567', email: 'a@b.vn' },
    };
    expect(buildFields(secrets)).toEqual({ droppedFields: 8 });
    const own = capture();
    createLogger('info', own).info(LOG.requestCompleted, secrets as LogFields);
    expect(own.lines.join('')).not.toMatch(/sentinel|argon2|\+84|a@b/);
    const prefixed = ['customerPhone', 'zaloCookie', 'zalo_cookie', 'tokenHash', 'clientSecret'];
    const others = ['Password', 'refresh-token', 'PHONE_E164', 'passwd', 'otpCode', 'jwtId'];
    for (const name of [...Object.keys(secrets), ...prefixed, ...others, 'Authorization']) {
      const spec = { service: 'svc', messages: ['m'], fields: { [name]: 'code' } } as const;
      expect(() => createLogger('info', capture(), spec)).toThrow('invalid field name');
    }
    for (const name of ['channelAccountId', 'closeCode', 'attempt', 'state']) {
      const spec = { service: 'svc', messages: ['m'], fields: { [name]: 'code' } } as const;
      expect(() => createLogger('info', capture(), spec)).not.toThrow();
    }
  });

  it('a service spec cannot name a field after an Object.prototype member', () => {
    const names = ['toString', 'constructor', 'hasOwnProperty', 'valueOf', 'isPrototypeOf'];
    for (const name of names) {
      const spec = { service: 'svc', messages: ['m'], fields: { [name]: 'code' } } as const;
      expect(() => createLogger('info', capture(), spec)).toThrow('invalid field name');
    }
    const proto = JSON.parse('{"__proto__":"code"}') as Record<string, FieldSpec>;
    expect(Object.hasOwn(proto, '__proto__')).toBe(true);
    const spec = { service: 'svc', messages: ['m'], fields: proto };
    expect(() => createLogger('info', capture(), spec)).toThrow('invalid field name');
  });

  it('reads only own fields: an inherited member is never present', () => {
    const leak = (v: unknown) => (v === undefined ? undefined : 'leak');
    expect(buildFields({}, { toString: leak, constructor: leak })).toEqual({});
    expect(buildFields({ toString: 'x' }, { toString: leak })).toEqual({ toString: 'leak' });
  });

  it('child() binds only the scope fields of a spec, and only the scope of the API', () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const out = capture();
    type F = { tenantId?: string; otherId?: string; code?: string };
    const fields = { tenantId: 'uuid', otherId: 'uuid', code: 'code' } as const;
    const log = createLogger<'m', F, F>('info', out, {
      service: 'svc',
      messages: ['m'],
      fields,
      scope: ['tenantId'],
    });
    log.child({ tenantId: a, otherId: b, code: 'X' }).info('m');
    expect(JSON.parse(out.lines[0] ?? '')).toEqual(
      expect.not.objectContaining({ otherId: b, code: 'X' }),
    );
    expect(JSON.parse(out.lines[0] ?? '')).toMatchObject({ tenantId: a });
    // No scope: a child binds nothing.
    const none = capture();
    createLogger<'m', F, F>('info', none, { service: 'svc', messages: ['m'], fields })
      .child({ tenantId: a })
      .info('m');
    expect(JSON.parse(none.lines[0] ?? '')).not.toHaveProperty('tenantId');
    // A scope naming an undeclared field is refused.
    const bad = { service: 'svc', messages: ['m'], fields, scope: ['userId'] as never };
    expect(() => createLogger('info', capture(), bad)).toThrow('invalid scope');
    // The API binds requestId, tenantId and userId only.
    const api = capture();
    createLogger('info', api)
      .child({ requestId: a, port: 3000, code: 'X' } as never)
      .info(LOG.listening);
    const [line] = checked(api.lines);
    expect(line).toMatchObject({ requestId: a });
    expect(line).not.toHaveProperty('port');
    expect(line).not.toHaveProperty('code');
  });

  it('a service { int } range keeps negative values inside it and drops the rest', () => {
    const out = capture();
    const log = createLogger('info', out, {
      service: 'svc',
      messages: ['svc.done'],
      fields: { delta: { int: [-50, 50] } },
    } satisfies LogSpec<'svc.done', { delta?: number }>);
    for (const delta of [-50, -1, 0, 50, -51, 51, 1.5, Number(PHONE)])
      log.info('svc.done', { delta });
    const kept = out.lines.map((l) => (JSON.parse(l) as { delta?: number }).delta);
    expect(kept).toEqual([-50, -1, 0, 50, undefined, undefined, undefined, undefined]);
  });

  it('flushLogs takes only a logger', async () => {
    // @ts-expect-error not a logger: it would flush nothing, silently
    await flushLogs({});
    const svc = createLogger('info', capture(), { service: 'svc', messages: ['m'], fields: {} });
    await expect(flushLogs(svc)).resolves.toBeUndefined();
  });

  it('accepts every declared event and nothing else', () => {
    for (const event of LOG_EVENTS) expect(buildFields({ event })).toEqual({ event });
    expect(buildFields({ event: 'request.completed' })).toEqual({ droppedFields: 1 });
  });

  it('keeps only declared config reasons keyed by variable names, never values', () => {
    const reason = LOG_CONFIG_REASONS[0];
    for (const valid of LOG_CONFIG_REASONS) {
      expect(buildFields({ reasons: { PUSH_VAPID_SUBJECT: valid } })).toEqual({
        reasons: { PUSH_VAPID_SUBJECT: valid },
      });
    }
    // A value, a phone or a secret as the reason text or as the name: that entry is dropped.
    expect(
      buildFields({
        reasons: {
          CRYPTO_MASTER_KEY: reason,
          PUSH_VAPID_SUBJECT: `mailto:${PHONE}@spa.vn`,
          PUSH_VAPID_PRIVATE_KEY: SECRET,
          [`P${PHONE}`]: reason,
          lower_case: reason,
        },
      }),
    ).toEqual({ reasons: { CRYPTO_MASTER_KEY: reason } });
    for (const reasons of [{ X: SECRET }, [reason], reason, new Map([['X', reason]]), null]) {
      expect(buildFields({ reasons })).toEqual({ droppedFields: 1 });
    }
    const own = capture();
    createLogger('info', own).fatal(LOG.startupFailed, {
      variables: ['PUSH_VAPID_SUBJECT'],
      reasons: { PUSH_VAPID_SUBJECT: reason, DB_HOST: SECRET as never },
    });
    const [line] = checked(own.lines);
    expect(line?.reasons).toEqual({ PUSH_VAPID_SUBJECT: reason });
    expect(own.lines.join('')).not.toContain(SECRET);
  });

  it('exports no logger constructor and no raw stream or destination', () => {
    expect(Object.keys(source).sort()).toEqual(
      [
        ...[
          'LOG',
          'LOG_CONFIG_REASONS',
          'LOG_DISPATCH_OUTCOMES',
          'LOG_EVENTS',
          'LOG_LEVELS',
          'REQUEST_ID',
          'UNMATCHED_ROUTE',
          'buildFields',
        ],
        ...['createLogger', 'errorFields', 'flushLogs', 'isLogContext', 'isValidRequestId'],
      ].sort(),
    );
  });

  it('applies the code digit limits to variables and errorType', () => {
    expect(buildFields({ variables: ['P0901234567', 'TEL_090_123_4567'] })).toEqual({
      droppedFields: 1,
    });
    expect(buildFields({ variables: ['DB_HOST', 'S3_PORT', 'P0901234567'] })).toEqual({
      variables: ['DB_HOST', 'S3_PORT'],
    });
    const named = (name: string) => Object.create({ constructor: { name } }) as object;
    expect(errorFields(named('P0901234567')).errorType).toBe('Object');
    expect(errorFields(named('TEL_090_123_4567')).errorType).toBe('Object');
    expect(errorFields(named('Http2Error')).errorType).toBe('Http2Error');
    const own = capture();
    createLogger('info', own).error(LOG.requestFailed, { err: named('P0901234567') });
    expect(checked(own.lines)[0]?.err).toEqual({ errorType: 'Object' });
    expect(own.lines.join('')).not.toContain(PHONE);
  });

  it('bound fields are validated and cannot be changed', () => {
    const own = capture();
    const tenantId = randomUUID();
    const logger = createLogger('info', own).child({
      ...{ tenantId, requestId: PHONE },
      ...{ password: SECRET },
    } as never);
    expect(Object.isFrozen(logger)).toBe(true);
    expect(Object.values(logger).every((v) => typeof v === 'function')).toBe(true);
    const raw = logger as unknown as Record<string, unknown>;
    expect(() => {
      raw.bound = { password: SECRET };
    }).toThrow(TypeError);
    expect(() => {
      raw.write = () => undefined;
    }).toThrow(TypeError);
    logger.info(LOG.listening);
    expect(checked(own.lines)).toMatchObject([{ tenantId, msg: 'listening' }]);
    expect(own.lines.join('')).not.toMatch(LEAK);
    expect(JSON.parse(own.lines[0] as string)).not.toHaveProperty('requestId');
  });

  it('drops a non-plain fields value at once, without listing its keys', () => {
    let listed = 0;
    const trap: ProxyHandler<object> = {
      ownKeys: (target) => {
        listed++;
        return Reflect.ownKeys(target);
      },
    };
    const nonPlain: unknown[] = [
      Buffer.alloc(1024 * 1024, 7),
      new Array<number>(5_000_000).fill(1),
      new Uint8Array(1024 * 1024),
      new Map([['password', SECRET]]),
      new Set([PHONE]),
      new (class Bag {
        password = SECRET;
      })(),
      new Proxy([], trap),
      new Proxy(new Map(), trap),
      new Proxy(Object.create(Array.prototype) as object, trap),
    ];
    const own = capture();
    const logger = createLogger('info', own);
    for (const fields of nonPlain) {
      expect(buildFields(fields)).toEqual({ droppedFields: 1 });
      logger.info(LOG.listening, fields as LogFields);
    }
    expect(listed).toBe(0);
    expect(checked(own.lines).map((l) => l.droppedFields)).toEqual(nonPlain.map(() => 1));
    expect(own.lines.join('')).not.toMatch(LEAK);
    // Plain objects (also without a prototype) are still read.
    const bare = Object.assign(Object.create(null) as object, { port: 1 });
    expect(buildFields(bare)).toEqual({ port: 1 });
    expect(buildFields(new Error('x'))).toMatchObject({ err: { errorType: 'Error' } });
  });
  describe('portal.code_dispatch (S24-01b)', () => {
    const tenantId = randomUUID();
    const dispatch = (fields: Record<string, unknown>) => {
      const own = capture();
      createLogger('info', own).info(LOG.portalCodeDispatch, fields as LogFields);
      return checked(own.lines)[0] as Record<string, unknown>;
    };

    it.each(LOG_DISPATCH_OUTCOMES.flatMap((o) => [true, false].map((r) => [o, r] as const)))(
      'keeps tenantId, outcome %s and reused %s',
      (outcome, reused) => {
        const line = dispatch({ tenantId, outcome, reused });
        expect(line).toMatchObject({ msg: 'portal.code_dispatch', tenantId, outcome, reused });
        expect(line).not.toHaveProperty('droppedFields');
      },
    );

    it('has the message in LOG', () => {
      expect(Object.values(LOG)).toContain('portal.code_dispatch');
    });

    it.each([PHONE, 'Sent', '', 7, {}])('drops outcome %j and counts it', (outcome) => {
      const line = dispatch({ tenantId, outcome, reused: false });
      expect(line).not.toHaveProperty('outcome');
      expect(line).toMatchObject({ tenantId, reused: false, droppedFields: 1 });
    });

    it.each(['true', 1, null])('drops reused %j and counts it', (reused) => {
      const line = dispatch({ tenantId, outcome: 'sent', reused });
      expect(line).not.toHaveProperty('reused');
      expect(line).toMatchObject({ outcome: 'sent', droppedFields: 1 });
    });

    it('drops a phone as tenantId and any phone, uid or code-value field', () => {
      const bad = dispatch({ tenantId: PHONE, outcome: 'sent', reused: true });
      expect(bad).not.toHaveProperty('tenantId');
      expect(bad.droppedFields).toBe(1);
      const text = capture();
      createLogger('info', text).info(LOG.portalCodeDispatch, {
        tenantId,
        outcome: 'sent',
        reused: false,
        phone: PHONE,
        uid: '7123456789012345678',
        codeValue: '123456',
      } as LogFields);
      const [line] = checked(text.lines);
      expect(line).toMatchObject({ droppedFields: 3 });
      expect(text.lines.join('')).not.toMatch(/0901234567|7123456789012345678|123456/);
    });
  });
});
