import { describe, expect, it } from 'vitest';
import {
  parseS25Handoff,
  runS25Scenarios,
  vietnamToday,
  type S25Handoff,
  type S25ScenarioIo,
} from './s25-e2e.scenarios.js';

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const party = (n: number, host: string) => ({
  host,
  tenantId: id(n),
  owner: { login: `owner${n}@example.vn`, password: 'SECRET-PW-DO-NOT-LEAK' },
  branchId: id(n + 1),
  warehouseId: id(n + 2),
  customerId: id(n + 3),
});
const handoff: S25Handoff = { a: party(10, 'a.spa.localhost'), b: party(20, 'b.spa.localhost') };
const PRODUCT = id(900);
const ORDER = id(901);
const PAYMENT = id(902);
const TOKEN = 'TOKEN-DO-NOT-LEAK';

type Reply = { status: number; body: unknown; cookies: string[] };
const ok = (status: number, body: unknown = {}): Reply => ({ status, body, cookies: [] });

/** A fake API: tracks the phase of the one sale and answers like the real routes do. */
function fakeIo(override?: (host: string, method: string, path: string) => Reply | undefined) {
  let phase: 'new' | 'paid' | 'cancelled' | 'reversed' = 'new';
  const calls: string[] = [];
  const io: S25ScenarioIo = {
    say: () => undefined,
    call: async (host, method, path) => {
      calls.push(`${method} ${host}${path}`);
      const forced = override?.(host, method, path);
      if (forced) return forced;
      if (path === '/auth/login') return ok(200, { accessToken: TOKEN });
      if (path.startsWith('/reports/revenue')) {
        const mine = host === handoff.a.host;
        const cash = !mine || phase === 'new' || phase === 'reversed' ? 0 : 600_000;
        return ok(200, {
          totalVnd: cash,
          unallocatedVnd: 0,
          byKind: [
            { kind: 'service', netVnd: 0 },
            { kind: 'package', netVnd: 0 },
            { kind: 'product', netVnd: cash },
            { kind: 'voucher', netVnd: 0 },
          ],
          bestSellers:
            mine && (phase === 'paid' || phase === 'cancelled')
              ? [
                  {
                    productId: PRODUCT,
                    soldQuantity: phase === 'paid' ? 4 : 0,
                    collectedVnd: 600_000,
                  },
                ]
              : [],
        });
      }
      if (host === handoff.b.host && method === 'GET') return ok(404, { code: 'NOT_FOUND' });
      if (path === '/inventory/products') return ok(201, { id: PRODUCT });
      if (path === '/inventory/documents') return ok(201, { id: id(903) });
      if (path.endsWith('/orders')) return ok(201, { id: ORDER });
      if (path.endsWith('/payments')) {
        phase = 'paid';
        return ok(201, { id: PAYMENT });
      }
      if (path.endsWith('/cancel')) {
        phase = 'cancelled';
        return ok(200);
      }
      if (path.endsWith('/reverse')) {
        phase = 'reversed';
        return ok(201, { id: id(904) });
      }
      return ok(500);
    },
  };
  return { io, calls };
}

describe('runS25Scenarios', () => {
  it('passes on a well-behaved API and ends with the reversal', async () => {
    const { io, calls } = fakeIo();
    await runS25Scenarios(handoff, io);
    expect(calls.at(-2)).toContain('/reverse');
    expect(calls.filter((c) => c.includes('b.spa.localhost') && c.startsWith('GET'))).not.toEqual(
      [],
    );
  });

  it('throws a short code when tenant B can read tenant A data (200 where 404 is required)', async () => {
    const { io } = fakeIo((host, method, path) =>
      host === handoff.b.host && path.startsWith('/inventory/products/') && method === 'GET'
        ? ok(200, { id: PRODUCT, name: 'LEAKED-NAME' })
        : undefined,
    );
    const error = await runS25Scenarios(handoff, io).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toBe('B product status 200');
  });

  it('throws when the report of B holds numbers of A', async () => {
    const { io } = fakeIo((host, _m, path) =>
      host === handoff.b.host && path.startsWith('/reports/revenue')
        ? ok(200, {
            totalVnd: 5,
            unallocatedVnd: 5,
            byKind: [
              { kind: 'service', netVnd: 0 },
              { kind: 'package', netVnd: 0 },
              { kind: 'product', netVnd: 0 },
              { kind: 'voucher', netVnd: 0 },
            ],
            bestSellers: [],
          })
        : undefined,
    );
    await expect(runS25Scenarios(handoff, io)).rejects.toThrow('B report holds A numbers');
  });

  it('throws when the sale is refused, and never leaks token, password or body', async () => {
    const { io } = fakeIo((_h, method, path) =>
      method === 'POST' && path.endsWith('/orders')
        ? ok(422, { detail: 'SECRET-BODY-TEXT', code: 'X' })
        : undefined,
    );
    const error = await runS25Scenarios(handoff, io).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toBe('sell status 422');
    for (const secret of [TOKEN, 'SECRET-PW-DO-NOT-LEAK', 'SECRET-BODY-TEXT', 'owner10@example.vn'])
      expect(error?.message).not.toContain(secret);
  });

  it('throws when the report does not balance', async () => {
    const { io } = fakeIo((_h, _m, path) =>
      path.startsWith('/reports/revenue')
        ? ok(200, {
            totalVnd: 7,
            unallocatedVnd: 0,
            byKind: [{ kind: 'product', netVnd: 0 }],
            bestSellers: [],
          })
        : undefined,
    );
    await expect(runS25Scenarios(handoff, io)).rejects.toThrow('A empty report kinds unbalanced');
  });
});

describe('parseS25Handoff', () => {
  it('accepts the handoff and rejects a missing or malformed field by name only', () => {
    expect(parseS25Handoff(handoff)).toEqual(handoff);
    expect(() => parseS25Handoff({ a: handoff.a })).toThrow('b shape');
    expect(() => parseS25Handoff({ ...handoff, a: { ...handoff.a, branchId: 'x' } })).toThrow(
      'a branchId',
    );
    expect(() => parseS25Handoff(null)).toThrow('handoff shape');
  });
});

describe('vietnamToday', () => {
  it('uses the Vietnam calendar day across the UTC midnight', () => {
    expect(vietnamToday(new Date('2026-12-10T16:59:00Z'))).toBe('2026-12-10');
    expect(vietnamToday(new Date('2026-12-10T17:00:00Z'))).toBe('2026-12-11');
  });
});
