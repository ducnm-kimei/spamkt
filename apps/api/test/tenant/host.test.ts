// S0-09b1: Host normalization, the tenant cache and the problem mapping of tenant resolution
// errors (#104). No database; one local HTTP server for the raw-byte Host and access-line tests.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createLogger, LOG } from '@spamkt/logger';
import { API_ERROR_CODES } from '@spamkt/shared';
import { DbAccessError } from '../../src/platform/db/index.js';
import {
  HOST_LOOKUP_RETRY_AFTER_S,
  sendProblem,
  toProblem,
} from '../../src/platform/errors/problem.filter.js';
import { requestLogging } from '../../src/platform/logger/http-logging.js';
import {
  CACHE_MAX,
  CACHE_TTL_MS,
  MISS_MAX,
  MISS_TTL_MS,
  normalizeHost,
  PENDING_MAX,
  REFRESH_PENDING_MAX,
  STALE_GRACE_MS,
  TenantDirectory,
  WARN_INTERVAL_MS,
} from '../../src/platform/tenant/host.js';

/** normalizeHost of a request with this one Host value. */
const normalize = (host: string | undefined) =>
  normalizeHost(host, host === undefined ? [] : [host]);

describe('normalizeHost', () => {
  it.each([
    ['demo.spa.localhost', 'demo.spa.localhost'],
    ['Demo.SPA.LocalHost', 'demo.spa.localhost'],
    ['demo.spa.localhost:80', 'demo.spa.localhost'],
    ['demo.spa.localhost:3000', 'demo.spa.localhost'],
    ['demo.spa.localhost:65535', 'demo.spa.localhost'],
    ['demo.spa.localhost.', 'demo.spa.localhost'],
    ['DEMO.spa.localhost.:8080', 'demo.spa.localhost'],
    ['spa-thu.vn', 'spa-thu.vn'],
    ['booking.spa-thu.com.vn', 'booking.spa-thu.com.vn'],
    // IDN: clients send punycode A-labels (làmđẹp.vn), in any case.
    ['xn--lmp-9ka0wy04n.vn', 'xn--lmp-9ka0wy04n.vn'],
    ['XN--LMP-9KA0WY04N.VN', 'xn--lmp-9ka0wy04n.vn'],
    ['spa.xn--lmp-9ka0wy04n.vn:443', 'spa.xn--lmp-9ka0wy04n.vn'],
    ['a1.b2', 'a1.b2'],
  ])('%s → %s', (raw, canonical) => {
    expect(normalize(raw)).toBe(canonical);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['a single label', 'localhost'],
    ['a single label with port', 'localhost:3000'],
    ['IPv4', '127.0.0.1'],
    ['IPv4 with port', '10.0.0.1:3000'],
    ['IPv4 short form', '127.1'],
    ['IPv4 hex', '0x7f.0.0.1'],
    ['IPv4 hex single', '0x7f000001'],
    ['IPv4 octal', '0177.0.0.1'],
    ['IPv4 decimal', '2130706433'],
    ['IPv4 with trailing dot', '127.0.0.1.'],
    ['numeric last label', 'spa.123'],
    ['hex-looking last label', 'spa.0x10'],
    ['bracketed IPv6', '[::1]'],
    ['bracketed IPv6 with port', '[::1]:3000'],
    ['bare IPv6', '::1'],
    ['IPv4-mapped IPv6', '[::ffff:127.0.0.1]'],
    ['leading space', ' demo.spa.localhost'],
    ['trailing space', 'demo.spa.localhost '],
    ['inner space', 'demo .spa.localhost'],
    ['tab', 'demo.spa.localhost\t'],
    ['control character', 'demo.spa.localhost\u0000'],
    ['comma list', 'demo.spa.localhost,other.spa.localhost'],
    ['scheme', 'http://demo.spa.localhost'],
    ['path', 'demo.spa.localhost/x'],
    ['query', 'demo.spa.localhost?x=1'],
    ['fragment', 'demo.spa.localhost#x'],
    ['credentials', 'user@demo.spa.localhost'],
    ['credentials with password', 'u:p@demo.spa.localhost'],
    ['backslash', 'demo.spa.localhost\\x'],
    ['percent-encoding', 'demo%2Espa.localhost'],
    ['underscore', 'demo_1.spa.localhost'],
    ['empty label', 'demo..spa.localhost'],
    ['leading dot', '.demo.spa.localhost'],
    ['two trailing dots', 'demo.spa.localhost..'],
    ['only a dot', '.'],
    ['leading hyphen', '-demo.spa.localhost'],
    ['trailing hyphen', 'demo-.spa.localhost'],
    ['63+ character label', `${'a'.repeat(64)}.vn`],
    ['oversized name', `${'a.'.repeat(130)}vn`],
    ['oversized header', `${'a'.repeat(300)}.vn`],
    ['port 0', 'demo.spa.localhost:0'],
    ['port with leading zero', 'demo.spa.localhost:080'],
    ['port too large', 'demo.spa.localhost:65536'],
    ['port too long', 'demo.spa.localhost:123456'],
    ['empty port', 'demo.spa.localhost:'],
    ['non-numeric port', 'demo.spa.localhost:http'],
    ['two ports', 'demo.spa.localhost:80:80'],
    ['ideographic full stop', 'demo。spa。localhost'],
    ['invalid IDN (disallowed code point)', 'a b.vn'],
    ['emoji label', '💆.vn'],
    // Non-ASCII is refused: IDN only as punycode (a raw Unicode name arrives latin1-decoded).
    ['Unicode IDN', 'làmđẹp.vn'],
    ['upper-case Unicode IDN', 'LÀMĐẸP.VN'],
    ['decomposed (NFD) Unicode IDN', 'làmđẹp.vn'.normalize('NFD')],
    ['latin1-decoded UTF-8 (mojibake)', Buffer.from('café.vn', 'utf8').toString('latin1')],
    ['latin1 letter', 'caf\u00e9.vn'],
    ['no-break space', 'a\u00a0b.vn'],
  ])('refuses %s', (_name, raw) => {
    expect(normalize(raw)).toBeUndefined();
  });

  it('refuses a Unicode Host sent as raw UTF-8 bytes (Node decodes them as latin1)', async () => {
    const seen: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      const values = req.rawHeaders.filter(
        (_, i) => i % 2 === 1 && /^host$/i.test(req.rawHeaders[i - 1]!),
      );
      seen.push(req.headers.host);
      res.end(String(normalizeHost(req.headers.host, values)));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      for (const name of ['café.vn', 'làmđẹp.vn']) {
        const reply = await new Promise<string>((resolve, reject) => {
          const socket = connect(port, '127.0.0.1', () => {
            socket.write(
              Buffer.concat([
                Buffer.from('GET / HTTP/1.1\r\nHost: '),
                Buffer.from(name, 'utf8'),
                Buffer.from('\r\nConnection: close\r\n\r\n'),
              ]),
            );
          });
          let data = '';
          socket.on('data', (chunk) => (data += String(chunk)));
          socket.on('end', () => resolve(data));
          socket.on('error', reject);
        });
        expect(reply.split('\r\n\r\n')[1]).toBe('undefined');
      }
      // The server saw mojibake, not the name (nor its punycode).
      expect(seen[0]).toBe(Buffer.from('café.vn', 'utf8').toString('latin1'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('refuses a repeated Host header, even with identical values', () => {
    expect(normalizeHost('a.vn', ['a.vn', 'a.vn'])).toBeUndefined();
    expect(normalizeHost('a.vn', ['a.vn', 'b.vn'])).toBeUndefined();
    expect(normalizeHost('a.vn', [])).toBeUndefined();
    expect(normalizeHost('a.vn', ['b.vn'])).toBeUndefined();
    expect(normalizeHost('a.vn', ['a.vn'])).toBe('a.vn');
    expect(normalizeHost(undefined, [])).toBeUndefined();
  });
});

const A = randomUUID();
const B = randomUUID();

/** A controllable clock, lookup and log capture. */
function directory(
  over: Partial<{
    max: number;
    missMax: number;
    pendingMax: number;
    refreshPendingMax: number;
  }> = {},
) {
  let now = 1_000;
  const answers = new Map<string, string | null>();
  const lookup = vi.fn(async (host: string) => answers.get(host) ?? null);
  const lines: { level: string; msg: string; code?: string; count?: number }[] = [];
  const logger = createLogger('info', {
    write: (line: string) => void lines.push(JSON.parse(line) as (typeof lines)[number]),
  });
  const dir = new TenantDirectory({ lookup, logger, now: () => now, ...over });
  return {
    dir,
    lookup,
    answers,
    lines,
    advance: (ms: number) => (now += ms),
  };
}

/** A promise with its resolve/reject. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const failed = () => new DbAccessError('HOST_LOOKUP_FAILED');

describe('TenantDirectory', () => {
  it('uses the planned bounds', () => {
    expect([CACHE_MAX, CACHE_TTL_MS]).toEqual([1024, 300_000]);
    expect([MISS_MAX, MISS_TTL_MS, STALE_GRACE_MS]).toEqual([1024, 30_000, 60_000]);
    expect(PENDING_MAX).toBeGreaterThan(0);
    expect(REFRESH_PENDING_MAX).toBeGreaterThan(0);
  });

  it('caches a positive answer for exactly the TTL; a hit never extends it', async () => {
    const t = directory();
    t.answers.set('a.vn', A);
    expect(await t.dir.resolve('a.vn')).toBe(A);
    t.answers.set('a.vn', B); // the directory changes
    t.advance(CACHE_TTL_MS - 1);
    expect(await t.dir.resolve('a.vn')).toBe(A); // still cached, and this hit does not extend it
    expect(t.lookup).toHaveBeenCalledTimes(1);
    t.advance(1);
    expect(await t.dir.resolve('a.vn')).toBe(B); // expired at exactly TTL: the new mapping
    expect(t.lookup).toHaveBeenCalledTimes(2);
  });

  it('a deleted mapping disappears after expiry (and becomes a cached miss)', async () => {
    const t = directory();
    t.answers.set('a.vn', A);
    await t.dir.resolve('a.vn');
    t.answers.delete('a.vn');
    t.advance(CACHE_TTL_MS);
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect([t.dir.size, t.dir.missSize]).toEqual([0, 1]);
  });

  it('caches a miss for exactly MISS_TTL_MS, separately from tenants', async () => {
    const t = directory();
    expect(await t.dir.resolve('a.vn')).toBeNull();
    t.answers.set('a.vn', A); // registered later
    t.advance(MISS_TTL_MS - 1);
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect(t.lookup).toHaveBeenCalledTimes(1);
    t.advance(1);
    expect(await t.dir.resolve('a.vn')).toBe(A);
    expect([t.dir.size, t.dir.missSize]).toEqual([1, 0]);
  });

  it('bounds the miss cache (LRU) without evicting tenants', async () => {
    const t = directory({ max: 2, missMax: 3 });
    t.answers.set('t.vn', A);
    await t.dir.resolve('t.vn');
    for (let i = 0; i < 10; i++) await t.dir.resolve(`m${i}.vn`);
    expect([t.dir.size, t.dir.missSize]).toEqual([1, 3]);
    t.lookup.mockClear();
    await t.dir.resolve('t.vn');
    await t.dir.resolve('m9.vn');
    expect(t.lookup).not.toHaveBeenCalled();
    await t.dir.resolve('m0.vn'); // evicted
    expect(t.lookup).toHaveBeenCalledExactlyOnceWith('m0.vn');
  });

  it('never caches a failure, and passes the error through', async () => {
    const t = directory();
    t.lookup.mockRejectedValueOnce(failed());
    await expect(t.dir.resolve('a.vn')).rejects.toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
    expect(t.dir.missSize).toBe(0);
    t.answers.set('a.vn', A);
    expect(await t.dir.resolve('a.vn')).toBe(A);
    expect(t.lookup).toHaveBeenCalledTimes(2);
  });

  it('a lookup that throws synchronously still frees its pending slot', async () => {
    const t = directory({ pendingMax: 1 });
    t.lookup.mockImplementationOnce(() => {
      throw new DbAccessError('HOST_INVALID');
    });
    await expect(t.dir.resolve('a.vn')).rejects.toMatchObject({ code: 'HOST_INVALID' });
    expect(await t.dir.resolve('b.vn')).toBeNull();
  });

  it('evicts the least recently used entry at the maximum', async () => {
    const t = directory({ max: 3 });
    for (const h of ['a.vn', 'b.vn', 'c.vn']) t.answers.set(h, A);
    t.answers.set('d.vn', B);
    for (const h of ['a.vn', 'b.vn', 'c.vn']) await t.dir.resolve(h);
    await t.dir.resolve('a.vn'); // a is now the most recent; b the least
    await t.dir.resolve('d.vn');
    expect(t.dir.size).toBe(3);
    t.lookup.mockClear();
    for (const h of ['a.vn', 'c.vn', 'd.vn']) await t.dir.resolve(h);
    expect(t.lookup).not.toHaveBeenCalled();
    await t.dir.resolve('b.vn'); // evicted: looked up again
    expect(t.lookup).toHaveBeenCalledExactlyOnceWith('b.vn');
  });

  it('holds at most 1024 entries by default', async () => {
    const t = directory();
    for (let i = 0; i <= CACHE_MAX; i++) {
      t.answers.set(`h${i}.vn`, A);
      await t.dir.resolve(`h${i}.vn`);
    }
    expect(t.dir.size).toBe(CACHE_MAX);
    t.lookup.mockClear();
    await t.dir.resolve('h0.vn'); // the oldest was evicted
    expect(t.lookup).toHaveBeenCalledOnce();
  });

  it('shares one lookup between concurrent requests for a hostname (single-flight)', async () => {
    const t = directory();
    const gate = deferred<string | null>();
    t.lookup.mockReturnValueOnce(gate.promise);
    const waiting = Array.from({ length: 50 }, () => t.dir.resolve('a.vn'));
    await Promise.resolve();
    gate.resolve(A);
    expect(await Promise.all(waiting)).toEqual(Array(50).fill(A));
    expect(t.lookup).toHaveBeenCalledOnce();
  });

  it('shares a failure too, then lets the next request try again', async () => {
    const t = directory();
    const gate = deferred<string | null>();
    t.lookup.mockReturnValueOnce(gate.promise);
    const waiting = [t.dir.resolve('a.vn'), t.dir.resolve('a.vn')];
    gate.reject(failed());
    for (const w of waiting) await expect(w).rejects.toBeInstanceOf(DbAccessError);
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect(t.lookup).toHaveBeenCalledTimes(2);
  });

  it('bounds pending lookups: excess unknown hostnames fail fast with HOST_LOOKUP_BUSY', async () => {
    const t = directory({ pendingMax: 2 });
    const gates = [deferred<string | null>(), deferred<string | null>()];
    t.lookup.mockReturnValueOnce(gates[0]!.promise).mockReturnValueOnce(gates[1]!.promise);
    const first = t.dir.resolve('a.vn');
    const second = t.dir.resolve('b.vn');
    const shared = t.dir.resolve('a.vn'); // joins the pending one: no new slot
    await expect(t.dir.resolve('c.vn')).rejects.toMatchObject({ code: 'HOST_LOOKUP_BUSY' });
    expect(t.lookup).toHaveBeenCalledTimes(2);
    gates[0]!.resolve(A);
    expect(await first).toBe(A);
    expect(await shared).toBe(A);
    expect(await t.dir.resolve('c.vn')).toBeNull(); // a slot is free again
    gates[1]!.resolve(null);
    expect(await second).toBeNull();
  });

  it('a flood of random hosts cannot make a known tenant’s refresh fail (separate caps)', async () => {
    const t = directory();
    t.answers.set('known.vn', A);
    await t.dir.resolve('known.vn');
    t.advance(CACHE_TTL_MS); // expired: the next request refreshes it
    const flood = deferred<string | null>();
    t.lookup.mockImplementation(async (host) => (host === 'known.vn' ? A : flood.promise));
    const floods = Array.from({ length: 200 }, (_, i) =>
      t.dir.resolve(`r${i}.vn`).then(
        () => 'ok',
        (e: DbAccessError) => e.code,
      ),
    );
    expect(await t.dir.resolve('known.vn')).toBe(A);
    flood.resolve(null);
    const codes = await Promise.all(floods);
    expect(codes.filter((c) => c === 'HOST_LOOKUP_BUSY')).toHaveLength(200 - PENDING_MAX);
    // Refreshes have their own cap too: beyond it a known tenant is served stale (within grace).
    const r = directory({ refreshPendingMax: 1 });
    r.answers.set('a.vn', A).set('b.vn', B);
    await r.dir.resolve('a.vn');
    await r.dir.resolve('b.vn');
    r.advance(CACHE_TTL_MS);
    const gate = deferred<string | null>();
    r.lookup.mockReturnValueOnce(gate.promise);
    const refreshing = r.dir.resolve('a.vn');
    expect(await r.dir.resolve('b.vn')).toBe(B); // cap full: stale B, no 503
    r.advance(STALE_GRACE_MS);
    await expect(r.dir.resolve('b.vn')).rejects.toMatchObject({ code: 'HOST_LOOKUP_BUSY' });
    gate.resolve(A);
    expect(await refreshing).toBe(A);
  });

  it('serves a stale tenant for STALE_GRACE_MS when its refresh fails, logged once', async () => {
    const t = directory();
    t.answers.set('a.vn', A);
    await t.dir.resolve('a.vn');
    t.advance(CACHE_TTL_MS);
    t.lookup.mockRejectedValue(failed());
    expect(await t.dir.resolve('a.vn')).toBe(A);
    t.advance(STALE_GRACE_MS - 1);
    expect(await t.dir.resolve('a.vn')).toBe(A);
    expect(t.lookup).toHaveBeenCalledTimes(3); // each request after expiry still tries a refresh
    t.advance(1);
    await expect(t.dir.resolve('a.vn')).rejects.toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
    expect(t.lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: LOG.tenantLookupDegraded,
        code: 'HOST_LOOKUP_STALE',
        count: 1,
      }),
    ]);
    expect(JSON.stringify(t.lines)).not.toContain('a.vn');
    // Once the database answers again, the fresh mapping replaces it.
    t.lookup.mockImplementation(async () => B);
    expect(await t.dir.resolve('a.vn')).toBe(B);
  });

  it('a miss after expiry is not served stale: the tenant is gone', async () => {
    const t = directory();
    t.answers.set('a.vn', A);
    await t.dir.resolve('a.vn');
    t.advance(CACHE_TTL_MS);
    t.answers.delete('a.vn');
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect(t.dir.size).toBe(0);
  });

  it('logs fast-fail busy answers at most once per interval, with their count', async () => {
    const t = directory({ pendingMax: 1 });
    const gate = deferred<string | null>();
    t.lookup.mockReturnValueOnce(gate.promise);
    const held = t.dir.resolve('held.vn');
    for (let i = 0; i < 100; i++) await t.dir.resolve(`x${i}.vn`).catch(() => undefined);
    t.advance(WARN_INTERVAL_MS);
    await t.dir.resolve('y.vn').catch(() => undefined);
    expect(t.lines.map(({ level, msg, code, count }) => ({ level, msg, code, count }))).toEqual([
      { level: 'warn', msg: LOG.tenantLookupDegraded, code: 'HOST_LOOKUP_BUSY', count: 1 },
      { level: 'warn', msg: LOG.tenantLookupDegraded, code: 'HOST_LOOKUP_BUSY', count: 100 },
    ]);
    gate.resolve(null);
    await held;
  });

  it('clear() empties the caches, keeps in-flight lookups shared, and they fill nothing', async () => {
    const t = directory();
    t.answers.set('a.vn', A);
    await t.dir.resolve('a.vn');
    await t.dir.resolve('miss.vn');
    const gate = deferred<string | null>();
    t.lookup.mockReturnValueOnce(gate.promise);
    const before = t.dir.resolve('b.vn');
    t.dir.clear();
    expect([t.dir.size, t.dir.missSize]).toEqual([0, 0]);
    const after = t.dir.resolve('b.vn'); // joins the in-flight lookup: no second database call
    gate.resolve(B);
    expect(await before).toBe(B); // its callers still get the answer
    expect(await after).toBe(B);
    expect(t.lookup).toHaveBeenCalledTimes(3);
    expect(t.dir.size).toBe(0);
  });

  it('uses performance.now() by default (monotonic, not Date.now())', async () => {
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const dir = new TenantDirectory({ lookup: async () => A });
      await dir.resolve('a.vn');
      expect(await dir.resolve('a.vn')).toBe(A);
      expect(dateNow).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('problem mapping of tenant resolution errors (#104)', () => {
  const req = { originalUrl: '/x', id: 'req-1' } as unknown as Request;

  /** sendProblem into a fake response: its headers, JSON body and the log lines. */
  function send(error: unknown) {
    const headers: Record<string, string> = {};
    let body = '';
    const res = {
      headersSent: false,
      set(name: string, value: string) {
        headers[name] = value;
        return this;
      },
      status() {
        return this;
      },
      type() {
        return this;
      },
      send(text: string) {
        body = text;
        return this;
      },
    } as unknown as Response;
    const lines: string[] = [];
    const logger = createLogger('info', { write: (line: string) => void lines.push(line) });
    sendProblem(error, req, res, logger);
    return { headers, body: JSON.parse(body) as object, lines };
  }

  it('TENANT_NOT_FOUND is a shared API error code', () => {
    expect(API_ERROR_CODES.TENANT_NOT_FOUND).toBe('TENANT_NOT_FOUND');
  });

  it('HOST_INVALID (a caller skipped normalizeHost) is a logged 500, not a 404', () => {
    expect(toProblem(new DbAccessError('HOST_INVALID'), req)).toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
    const { lines, headers } = send(new DbAccessError('HOST_INVALID'));
    expect(headers['Retry-After']).toBeUndefined();
    expect(lines.map((l) => JSON.parse(l) as object)).toMatchObject([
      { level: 'error', err: { errorType: 'DbAccessError', code: 'HOST_INVALID' } },
    ]);
  });

  it('HOST_LOOKUP_FAILED is a sanitized 503 with Retry-After, logged by code only', () => {
    const { headers, body, lines } = send(new DbAccessError('HOST_LOOKUP_FAILED'));
    expect(body).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    expect(body).not.toHaveProperty('detail');
    expect(headers['Retry-After']).toBe(String(HOST_LOOKUP_RETRY_AFTER_S));
    expect(lines.map((l) => JSON.parse(l) as object)).toMatchObject([
      { level: 'error', err: { errorType: 'DbAccessError', code: 'HOST_LOOKUP_FAILED' } },
    ]);
    expect(lines.join('')).not.toMatch(/lookup failed|tenant domain/);
  });

  it('HOST_LOOKUP_BUSY is the same 503 with Retry-After, without a per-request error line', () => {
    const { headers, body, lines } = send(new DbAccessError('HOST_LOOKUP_BUSY'));
    expect(body).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    expect(headers['Retry-After']).toBe(String(HOST_LOOKUP_RETRY_AFTER_S));
    expect(lines).toEqual([]);
  });

  it('a busy 503 access line is a warn; a failed lookup’s stays an error', async () => {
    const lines: { level: string; msg: string }[] = [];
    const logger = createLogger('info', {
      write: (line: string) => void lines.push(JSON.parse(line) as (typeof lines)[number]),
    });
    const logging = requestLogging(logger);
    // The Express response methods sendProblem uses, on a plain node:http response.
    const server = createServer((rq, rs) => {
      const res = Object.assign(rs, {
        set: (name: string, value: string) => (rs.setHeader(name, value), res),
        status: (code: number) => ((rs.statusCode = code), res),
        type: (type: string) => (rs.setHeader('Content-Type', type), res),
        send: (body: string) => (rs.end(body), res),
      });
      const code = rq.url === '/busy' ? 'HOST_LOOKUP_BUSY' : 'HOST_LOOKUP_FAILED';
      logging(rq, rs, () =>
        sendProblem(new DbAccessError(code), rq as Request, res as unknown as Response, logger),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      for (const path of ['/busy', '/failed']) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`);
        expect(res.status).toBe(503);
        expect(res.headers.get('retry-after')).toBe('1');
        await res.text();
      }
      await vi.waitFor(() =>
        expect(lines.filter((l) => l.msg === LOG.requestCompleted)).toHaveLength(2),
      );
      expect(lines.map(({ level, msg }) => [level, msg])).toEqual([
        ['warn', LOG.requestCompleted],
        ['error', LOG.requestFailed],
        ['error', LOG.requestCompleted],
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('other database errors keep their mapping (DB_CLOSED 503 without Retry-After, TX_* 500)', () => {
    expect(toProblem(new DbAccessError('DB_CLOSED'), req).status).toBe(503);
    expect(send(new DbAccessError('DB_CLOSED')).headers['Retry-After']).toBeUndefined();
    expect(toProblem(new DbAccessError('TX_NESTED'), req).status).toBe(500);
  });
});
