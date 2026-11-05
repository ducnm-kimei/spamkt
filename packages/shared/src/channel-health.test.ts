import { describe, expect, it } from 'vitest';
import { SESSION_STATES } from './messaging.ts';
import {
  channelAvailabilityOf,
  channelHealthItemSchema,
  channelHealthQuerySchema,
  channelStatusItemSchema,
  isProbeUnconfirmed,
} from './channel-health.ts';

const asOf = new Date('2026-11-05T12:00:00.000Z');
const before = (ms: number) => new Date(asOf.getTime() - ms);
const id = '019a52a0-0000-7000-8000-000000000001';
const health = {
  id,
  branchId: id,
  branchName: 'Branch',
  displayName: null,
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: asOf.toISOString(),
  lastEventAt: null,
  lastProbeAt: null,
  lastConnectedAt: null,
  drops24h: 0,
  unconfirmed: true,
};
const status = { channelAccountId: id, branchId: id, branchName: 'Branch', status: 'ok' };

describe('isProbeUnconfirmed', () => {
  it.each([
    { sessionState: 'connected' as const, lastProbeAt: null, expected: true },
    { sessionState: 'connected' as const, lastProbeAt: before(180_000), expected: false },
    { sessionState: 'connected' as const, lastProbeAt: before(180_001), expected: true },
    ...SESSION_STATES.filter((state) => state !== 'connected').map((sessionState) => ({
      sessionState,
      lastProbeAt: before(999_999),
      expected: false,
    })),
  ])('$sessionState / $lastProbeAt → $expected', ({ expected, ...row }) => {
    expect(isProbeUnconfirmed(row, asOf)).toBe(expected);
    if (row.lastProbeAt !== null) {
      expect(isProbeUnconfirmed({ ...row, lastProbeAt: row.lastProbeAt.toISOString() }, asOf)).toBe(
        expected,
      );
    }
  });
});

describe('channelAvailabilityOf', () => {
  it.each(
    SESSION_STATES.flatMap((sessionState) =>
      [0, 300_000, 300_001].map((age) => ({
        sessionState,
        age,
        expected:
          ['qr_required', 'taken_over', 'blocked'].includes(sessionState) ||
          (['disconnected', 'connecting'].includes(sessionState) && age > 300_000)
            ? 'degraded'
            : 'ok',
      })),
    ),
  )('$sessionState at age $age → $expected', ({ sessionState, age, expected }) => {
    const statusChangedAt = before(age);
    const lastProbeAt = asOf;
    expect(channelAvailabilityOf({ sessionState, statusChangedAt, lastProbeAt }, asOf)).toBe(
      expected,
    );
    expect(
      channelAvailabilityOf(
        {
          sessionState,
          statusChangedAt: statusChangedAt.toISOString(),
          lastProbeAt: lastProbeAt.toISOString(),
        },
        asOf,
      ),
    ).toBe(expected);
  });
});

describe('invalid timestamps', () => {
  it.each(['not-a-date', new Date(NaN)])('fails closed for %s', (invalid) => {
    const row = { sessionState: 'connected' as const, statusChangedAt: asOf, lastProbeAt: asOf };
    expect(isProbeUnconfirmed({ ...row, lastProbeAt: invalid }, asOf)).toBe(true);
    expect(isProbeUnconfirmed(row, new Date(NaN))).toBe(true);
    expect(channelAvailabilityOf({ ...row, lastProbeAt: invalid }, asOf)).toBe('degraded');
    for (const sessionState of SESSION_STATES) {
      expect(channelAvailabilityOf({ ...row, sessionState, statusChangedAt: invalid }, asOf)).toBe(
        'degraded',
      );
      expect(channelAvailabilityOf({ ...row, sessionState }, new Date(NaN))).toBe('degraded');
    }
  });
});

describe('connected availability', () => {
  it.each([
    { probe: null, expected: 'degraded' },
    { probe: before(0), expected: 'ok' },
    { probe: before(300_000), expected: 'ok' },
    { probe: before(300_001), expected: 'degraded' },
  ])('probe $probe → $expected', ({ probe, expected }) => {
    const row = { sessionState: 'connected' as const, statusChangedAt: asOf, lastProbeAt: probe };
    expect(channelAvailabilityOf(row, asOf)).toBe(expected);
    expect(
      channelAvailabilityOf(
        {
          ...row,
          statusChangedAt: asOf.toISOString(),
          lastProbeAt: probe?.toISOString() ?? null,
        },
        asOf,
      ),
    ).toBe(expected);
  });
});

describe('health contracts', () => {
  it('accepts branch names longer than 200 characters', () => {
    const branchName = 'B'.repeat(201);
    expect(channelHealthItemSchema.parse({ ...health, branchName }).branchName).toBe(branchName);
    expect(channelStatusItemSchema.parse({ ...status, branchName }).branchName).toBe(branchName);
  });
  it('accepts the bounded public projections', () => {
    expect(channelHealthItemSchema.parse(health)).toEqual(health);
    expect(channelStatusItemSchema.parse(status)).toEqual(status);
  });
  it.each(['selfUid', 'sessionEnc', 'phone'])('health rejects extra %s', (key) => {
    expect(channelHealthItemSchema.safeParse({ ...health, [key]: 'secret' }).success).toBe(false);
  });
  it.each(['sessionState', 'statusReason'])('status rejects extra %s', (key) => {
    expect(channelStatusItemSchema.safeParse({ ...status, [key]: 'connected' }).success).toBe(
      false,
    );
  });
  it.each(['0', '101', 'abc'])('rejects limit %s', (limit) => {
    expect(channelHealthQuerySchema.safeParse({ limit }).success).toBe(false);
  });
  it('defaults to 50 and validates cursor and unknown query fields', () => {
    expect(channelHealthQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(channelHealthQuerySchema.parse({ limit: '100', cursor: id })).toEqual({
      limit: 100,
      cursor: id,
    });
    expect(channelHealthQuerySchema.safeParse({ cursor: 'bad' }).success).toBe(false);
    expect(channelHealthQuerySchema.safeParse({ extra: 'bad' }).success).toBe(false);
  });
});
