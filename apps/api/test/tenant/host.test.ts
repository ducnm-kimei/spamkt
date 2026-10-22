// S0-09b1: Host normalization, the positive-only tenant cache and the problem mapping of tenant
// resolution errors (#104). Pure tests: no database, no server.
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@spamkt/logger';
import { DbAccessError } from '../../src/platform/db/index.js';
import {
  HOST_LOOKUP_RETRY_AFTER_S,
  sendProblem,
  TENANT_NOT_FOUND,
  toProblem,
} from '../../src/platform/errors/problem.filter.js';
import {
  CACHE_MAX,
  CACHE_TTL_MS,
  normalizeHost,
  PENDING_MAX,
  TenantDirectory,
} from '../../src/platform/tenant/host.js';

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
    // IDN: Unicode and its punycode are the same canonical name.
    ['làmđẹp.vn', 'xn--lmp-9ka0wy04n.vn'],
    ['LÀMĐẸP.VN', 'xn--lmp-9ka0wy04n.vn'],
    ['làmđẹp.vn decomposed (NFD)', 'xn--lmp-9ka0wy04n.vn'],
    ['xn--lmp-9ka0wy04n.vn', 'xn--lmp-9ka0wy04n.vn'],
    ['spa.xn--lmp-9ka0wy04n.vn:443', 'spa.xn--lmp-9ka0wy04n.vn'],
    ['a1.b2', 'a1.b2'],
  ])('%s → %s', (raw, canonical) => {
    const value = raw.endsWith(' decomposed (NFD)') ? raw.split(' ')[0]!.normalize('NFD') : raw;
    expect(normalizeHost(value)).toBe(canonical);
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
  ])('refuses %s', (_name, raw) => {
    expect(normalizeHost(raw)).toBeUndefined();
  });

  it('refuses a repeated Host header, even with identical values', () => {
    expect(normalizeHost('a.vn', ['a.vn', 'a.vn'])).toBeUndefined();
    expect(normalizeHost('a.vn', ['a.vn', 'b.vn'])).toBeUndefined();
    expect(normalizeHost('a.vn', [])).toBeUndefined();
    expect(normalizeHost('a.vn', ['b.vn'])).toBeUndefined();
    expect(normalizeHost('a.vn', ['a.vn'])).toBe('a.vn');
  });
});

const A = randomUUID();
const B = randomUUID();

/** A controllable clock and lookup. */
function directory(over: { max?: number; pendingMax?: number } = {}) {
  let now = 1_000;
  const answers = new Map<string, string | null>();
  const lookup = vi.fn(async (host: string) => answers.get(host) ?? null);
  const dir = new TenantDirectory({ lookup, now: () => now, ...over });
  return {
    dir,
    lookup,
    answers,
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

describe('TenantDirectory', () => {
  it('uses the planned bounds', () => {
    expect([CACHE_MAX, CACHE_TTL_MS]).toEqual([1024, 300_000]);
    expect(PENDING_MAX).toBeGreaterThan(0);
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

  it('a deleted mapping disappears after expiry', async () => {
    const t = directory();
    t.answers.set('a.vn', A);
    await t.dir.resolve('a.vn');
    t.answers.delete('a.vn');
    t.advance(CACHE_TTL_MS);
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect(t.dir.size).toBe(0);
  });

  it('never caches a miss', async () => {
    const t = directory();
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect(t.lookup).toHaveBeenCalledTimes(2);
    t.answers.set('a.vn', A); // registered later: visible at once
    expect(await t.dir.resolve('a.vn')).toBe(A);
    expect(t.dir.size).toBe(1);
  });

  it('never caches a failure, and passes the error through', async () => {
    const t = directory();
    t.lookup.mockRejectedValueOnce(new DbAccessError('HOST_LOOKUP_FAILED'));
    await expect(t.dir.resolve('a.vn')).rejects.toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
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
    gate.reject(new DbAccessError('HOST_LOOKUP_FAILED'));
    for (const w of waiting) await expect(w).rejects.toBeInstanceOf(DbAccessError);
    expect(await t.dir.resolve('a.vn')).toBeNull();
    expect(t.lookup).toHaveBeenCalledTimes(2);
  });

  it('bounds pending lookups: excess hostnames fail fast with HOST_LOOKUP_FAILED', async () => {
    const t = directory({ pendingMax: 2 });
    const gates = [deferred<string | null>(), deferred<string | null>()];
    t.lookup.mockReturnValueOnce(gates[0]!.promise).mockReturnValueOnce(gates[1]!.promise);
    const first = t.dir.resolve('a.vn');
    const second = t.dir.resolve('b.vn');
    const shared = t.dir.resolve('a.vn'); // joins the pending one: no new slot
    await expect(t.dir.resolve('c.vn')).rejects.toMatchObject({ code: 'HOST_LOOKUP_FAILED' });
    expect(t.lookup).toHaveBeenCalledTimes(2);
    gates[0]!.resolve(A);
    expect(await first).toBe(A);
    expect(await shared).toBe(A);
    expect(await t.dir.resolve('c.vn')).toBeNull(); // a slot is free again
    gates[1]!.resolve(null);
    expect(await second).toBeNull();
  });

  it('clear() empties the cache and a lookup started before it fills nothing', async () => {
    const t = directory();
    t.answers.set('a.vn', A);
    await t.dir.resolve('a.vn');
    const gate = deferred<string | null>();
    t.lookup.mockReturnValueOnce(gate.promise);
    const before = t.dir.resolve('b.vn');
    t.dir.clear();
    expect(t.dir.size).toBe(0);
    gate.resolve(B);
    expect(await before).toBe(B); // its caller still gets the answer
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

  it('HOST_INVALID is the same 404 TENANT_NOT_FOUND as an unknown host', () => {
    expect(toProblem(new DbAccessError('HOST_INVALID'), req)).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      code: TENANT_NOT_FOUND,
      instance: '/:unmatched',
      requestId: 'req-1',
    });
  });

  it('HOST_LOOKUP_FAILED is a sanitized 503 with Retry-After, logged by code only', () => {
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
    sendProblem(new DbAccessError('HOST_LOOKUP_FAILED'), req, res, logger);
    expect(JSON.parse(body)).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    expect(JSON.parse(body)).not.toHaveProperty('detail');
    expect(headers['Retry-After']).toBe(String(HOST_LOOKUP_RETRY_AFTER_S));
    expect(lines.map((l) => JSON.parse(l) as object)).toMatchObject([
      { level: 'error', err: { errorType: 'DbAccessError', code: 'HOST_LOOKUP_FAILED' } },
    ]);
    expect(lines.join('')).not.toMatch(/lookup failed|tenant domain/);
  });

  it('other database errors keep their mapping (DB_CLOSED 503 without Retry-After, TX_* 500)', () => {
    expect(toProblem(new DbAccessError('DB_CLOSED'), req).status).toBe(503);
    expect(toProblem(new DbAccessError('TX_NESTED'), req).status).toBe(500);
  });
});
