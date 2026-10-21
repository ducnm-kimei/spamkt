import { STATUS_CODES } from 'node:http';
import { describe, expect, it } from 'vitest';
import * as shared from './index.js';
import {
  API_ERROR_CODES,
  CURSOR_MAX_LENGTH,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  PROBLEM_CONTENT_TYPE,
  cursorQuerySchema,
  errorCodeSchema,
  pageLimitSchema,
  pageSchema,
  problemSchema,
} from './index.js';
import { z } from 'zod';

// Same derivation as apps/api toProblem: the status title in upper snake case, 500 → INTERNAL_ERROR.
const statusCode = (status: number) =>
  status === 500
    ? 'INTERNAL_ERROR'
    : (STATUS_CODES[status] ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');

// Shapes apps/api sends today (toProblem in apps/api/src/platform/errors/problem.filter.ts).
const notReady = {
  type: 'about:blank',
  title: 'Service Unavailable',
  status: 503,
  code: 'NOT_READY',
  instance: '/readyz',
  requestId: '0b8c0a7e-2f4e-4c3a-9d55-3f0e8a2b7c11',
};
const business = {
  type: 'about:blank',
  title: 'Conflict',
  status: 409,
  code: 'SLOT_TAKEN',
  instance: '/api/appointments/:id',
  requestId: 'req-1',
  detail: 'The slot was just booked.',
};

describe('problemSchema', () => {
  it.each([notReady, business, { ...notReady, instance: '/:unmatched', code: 'NOT_FOUND' }])(
    'accepts a runtime problem (%#)',
    (problem) => {
      expect(problemSchema.parse(problem)).toEqual(problem);
    },
  );

  it('uses the RFC 9457 media type', () => {
    expect(PROBLEM_CONTENT_TYPE).toBe('application/problem+json');
  });

  it('accepts the code apps/api derives for every 4xx/5xx status', () => {
    for (const status of Object.keys(STATUS_CODES).map(Number)) {
      if (status < 400 || status > 599) continue;
      const code = statusCode(status);
      expect(errorCodeSchema.safeParse(code).success, `${status} → ${code}`).toBe(true);
      expect(problemSchema.safeParse({ ...notReady, status, code }).success).toBe(true);
    }
  });

  it('keeps unknown future business codes representable', () => {
    expect(problemSchema.parse({ ...business, code: 'ZALO_SESSION_EXPIRED' }).code).toBe(
      'ZALO_SESSION_EXPIRED',
    );
  });

  it.each<[string, unknown]>([
    ['status below 400', { ...notReady, status: 399 }],
    ['status above 599', { ...notReady, status: 600 }],
    ['fractional status', { ...notReady, status: 503.5 }],
    ['string status', { ...notReady, status: '503' }],
    ['other type', { ...notReady, type: 'https://example.com/problem' }],
    ['lower-case code', { ...notReady, code: 'not_ready' }],
    ['one-letter code', { ...notReady, code: 'X' }],
    ['code over 64 chars', { ...notReady, code: `A${'B'.repeat(64)}` }],
    ['raw instance', { ...notReady, instance: 'readyz' }],
    ['empty requestId', { ...notReady, requestId: '' }],
    ['empty title', { ...notReady, title: '' }],
    ['detail over 500 chars', { ...business, detail: 'x'.repeat(501) }],
    ['null', null],
  ])('rejects %s', (_, value) => {
    expect(problemSchema.safeParse(value).success).toBe(false);
  });

  it.each(['type', 'title', 'status', 'code', 'instance', 'requestId'])('requires %s', (field) => {
    const rest: Record<string, unknown> = { ...notReady };
    delete rest[field];
    expect(problemSchema.safeParse(rest).success).toBe(false);
  });
});

describe('API_ERROR_CODES', () => {
  it('maps each name to itself and is a valid error code', () => {
    for (const [name, code] of Object.entries(API_ERROR_CODES)) {
      expect(code).toBe(name);
      expect(errorCodeSchema.safeParse(code).success).toBe(true);
    }
  });

  it('matches the codes apps/api derives from statuses', () => {
    const derived = [400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 500, 502, 503, 504];
    for (const status of derived) {
      expect(Object.values(API_ERROR_CODES)).toContain(statusCode(status));
    }
  });
});

describe('cursor pagination', () => {
  it('defaults the limit and omits the cursor on the first page', () => {
    expect(cursorQuerySchema.parse({})).toEqual({ limit: PAGE_LIMIT_DEFAULT });
    expect(PAGE_LIMIT_DEFAULT).toBeLessThanOrEqual(PAGE_LIMIT_MAX);
  });

  it('reads query-string values', () => {
    expect(cursorQuerySchema.parse({ cursor: 'abc', limit: '25' })).toEqual({
      cursor: 'abc',
      limit: 25,
    });
  });

  it.each([1, PAGE_LIMIT_MAX, '1', String(PAGE_LIMIT_MAX)])('accepts limit %j', (limit) => {
    expect(pageLimitSchema.parse(limit)).toBe(Number(limit));
  });

  it.each([0, -1, 1.5, PAGE_LIMIT_MAX + 1, '0', '', ' 5', '2.5', '1e1', '0x10', '101', null, []])(
    'rejects limit %j',
    (limit) => {
      expect(pageLimitSchema.safeParse(limit).success).toBe(false);
    },
  );

  it.each(['', 'x'.repeat(CURSOR_MAX_LENGTH + 1), 42, null])('rejects cursor %j', (cursor) => {
    expect(cursorQuerySchema.safeParse({ cursor }).success).toBe(false);
  });

  it('builds a page envelope with a nullable next cursor', () => {
    const page = pageSchema(z.object({ id: z.string() }));
    expect(page.parse({ items: [{ id: 'a' }], nextCursor: 'n1' }).nextCursor).toBe('n1');
    expect(page.parse({ items: [], nextCursor: null })).toEqual({ items: [], nextCursor: null });
    expect(page.safeParse({ items: [] }).success).toBe(false);
    expect(page.safeParse({ items: [{ id: 1 }], nextCursor: null }).success).toBe(false);
    expect(page.safeParse({ items: [], nextCursor: '' }).success).toBe(false);
  });
});

describe('barrel', () => {
  it('keeps the messaging exports and leaves FakeChannel to the testing subpath', () => {
    expect(shared).toHaveProperty('channelKindSchema');
    expect(shared).toHaveProperty('toUtcInstant');
    expect(shared).not.toHaveProperty('FakeChannel');
  });
});
