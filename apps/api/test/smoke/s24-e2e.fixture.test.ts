import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseS24Handoff, s24E2eFixture } from './s24-e2e.fixture.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T = id(1);
const BRANCH = id(2);
const A1 = id(3);
const A2 = id(4);
const MANAGER_ROLE = id(5);
const SALE_ROLE = id(6);
const settings = {
  enabled: false,
  displayName: 'Spa',
  intro: null,
  primaryColor: '#112233',
  showPrices: true,
  senderChannelAccountId: null,
  visitReminderText: null,
  consentTextVersion: null,
  termsVersion: 'old',
  clinicalDefaultPhotosVisible: false,
  clinicalDefaultNotesVisible: false,
  version: 7,
};

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
  vi.restoreAllMocks();
});

async function run(opts: { saleSeesAll?: boolean } = {}) {
  dir = mkdtempSync(join(tmpdir(), 's24-fixture-'));
  const calls: { who: 'A' | 'B'; method: string; path: string; body?: unknown; status?: number }[] =
    [];
  const staffRoles: string[] = [];
  const convs: {
    id: string;
    customerId: string;
    channelAccountId: string;
    lastMessagePreview: string;
  }[] = [];
  // Customer id -> portal reads still empty after the staff added the phone (forces one retry).
  const staffPhones = new Map<string, number>();
  let seq = 100;
  const make =
    (who: 'A' | 'B') => async (method: string, path: string, body?: unknown, status?: number) => {
      calls.push({ who, method, path, body, status });
      if (path === '/roles')
        return {
          items: [
            { id: MANAGER_ROLE, systemKey: 'manager' },
            { id: SALE_ROLE, systemKey: 'sale' },
          ],
        };
      if (path === '/portal-settings' && method === 'GET') return { settings };
      if (path === '/conversations') {
        // The "customer" appears once the inbound file was written.
        for (const f of readdirSync(join(dir, A1)).filter((n) => n.startsWith('inbound-'))) {
          const m = JSON.parse(readFileSync(join(dir, A1, f), 'utf8')) as { text: string };
          if (!convs.some((c) => c.lastMessagePreview === m.text))
            convs.push({
              id: id(seq++),
              customerId: id(seq++),
              channelAccountId: A1,
              lastMessagePreview: m.text,
            });
        }
        return { items: convs };
      }
      const [, customerId = '', leaf] = /^\/customers\/([^/]+)\/(phones|portal)$/.exec(path) ?? [];
      if (leaf === 'phones' && method === 'POST') staffPhones.set(customerId, 1);
      if (leaf === 'portal') {
        // Only one Zalo profile lookup per account per 10 minutes: the first conversation gets its
        // phone from the profile, any later one only after the staff entered it.
        const fromProfile = convs[0]?.customerId === customerId;
        const emptyReads = staffPhones.get(customerId);
        if (emptyReads) staffPhones.set(customerId, emptyReads - 1);
        return { state: 'available', phones: fromProfile || emptyReads === 0 ? ['x'] : [] };
      }
      return {};
    };
  const out = vi.spyOn(process.stdout, 'write');
  const result = await s24E2eFixture(
    {
      tenantId: T,
      host: 'a.spa.localhost',
      branchId: BRANCH,
      accountA1: A1,
      accountA2: A2,
      controlDir: dir,
      owner: { login: 'o@example.invalid', password: 'p' },
      other: {
        tenantId: id(9),
        host: 'b.spa.localhost',
        owner: { login: 'b@example.invalid', password: 'p' },
      },
    },
    {
      request: make('A') as never,
      requestB: make('B') as never,
      as: async (_p, _m, path) => ({
        status: opts.saleSeesAll || path.includes(convs[0]?.customerId ?? '?') ? 200 : 404,
        body: null,
      }),
      staff: async (assignment, name) => {
        staffRoles.push(assignment.roleId);
        return { userId: id(seq++), name, login: `${name}@example.invalid`, password: 'x' };
      },
      until: async <V>(probe: () => Promise<V | string>) => {
        for (let i = 0; i < 5; i += 1) {
          const v = await probe();
          if (typeof v !== 'string') return v;
        }
        throw new Error('timeout');
      },
    },
  );
  expect(out).not.toHaveBeenCalled();
  return { result, calls, staffRoles };
}

describe('s24E2eFixture', () => {
  it('creates manager and sale, enables portal A with sender A1 and B without, then assigns', async () => {
    const { calls, staffRoles } = await run();
    expect(staffRoles).toEqual([MANAGER_ROLE, SALE_ROLE]);
    const puts = calls.filter((c) => c.method === 'PUT' && c.path === '/portal-settings');
    expect(puts.map((c) => c.who)).toEqual(['A', 'B']);
    expect(puts[0]?.body).toMatchObject({ enabled: true, senderChannelAccountId: A1 });
    expect((puts[1]?.body as Record<string, unknown>).senderChannelAccountId).toBeNull();
    const roles = calls.findIndex((c) => c.path === '/roles');
    const putA = calls.indexOf(puts[0]!);
    const putB = calls.indexOf(puts[1]!);
    const assign = calls.findIndex((c) => c.path.endsWith('/assignees'));
    expect(roles).toBeLessThan(putA);
    expect(putA).toBeLessThan(putB);
    expect(putB).toBeLessThan(assign);
  });

  it('writes lookups.json and profiles.json atomically and returns a valid handoff', async () => {
    const { result } = await run();
    const lookups = JSON.parse(readFileSync(join(dir, A1, 'lookups.json'), 'utf8')) as object;
    const profiles = JSON.parse(readFileSync(join(dir, A1, 'profiles.json'), 'utf8')) as object;
    expect(Object.keys(lookups)).toHaveLength(2);
    expect(Object.keys(lookups).every((k) => k.startsWith('84'))).toBe(true);
    expect(profiles).toEqual({ [result.p3.uid]: { phoneNumber: `84${result.p3.phone.slice(1)}` } });
    expect(readdirSync(join(dir, A1)).some((n) => n.endsWith('.tmp'))).toBe(false);
    expect(existsSync(join(dir, A2))).toBe(false);
    expect(() => parseS24Handoff(JSON.parse(JSON.stringify(result)))).not.toThrow();
  });

  it('has the owner of tenant A add the phone of customer 4 once, and none for customer 3', async () => {
    const { result, calls } = await run();
    const added = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/phones'));
    expect(added).toEqual([
      {
        who: 'A',
        method: 'POST',
        path: `/customers/${result.p4.customerId}/phones`,
        body: { phone: result.p4.phone },
        status: 201,
      },
    ]);
  });

  it('throws "sale scope" when the sale also sees the other customer', async () => {
    await expect(run({ saleSeesAll: true })).rejects.toThrow('sale scope');
  });
});

describe('parseS24Handoff', () => {
  const person = (n: number) => ({
    login: `u${n}@example.invalid`,
    password: 'x',
    userId: id(n),
    name: `U${n}`,
  });
  const good = () => ({
    tenantId: id(1),
    host: 'a.spa.localhost',
    branchId: id(2),
    accountA1: id(3),
    accountA2: id(4),
    owner: { login: 'o@example.invalid', password: 'p' },
    manager: person(20),
    sale: person(21),
    p1: { phone: '0900000001', uid: 'u1' },
    p2: { phone: '0900000002', uidA: 'ua', uidB: 'ub' },
    p3: { phone: '0900000003', uid: 'u3', conversationId: id(30), customerId: id(31) },
    p4: { phone: '0900000004', uid: 'u4', conversationId: id(32), customerId: id(33) },
    other: {
      tenantId: id(9),
      host: 'b.spa.localhost',
      owner: { login: 'b@example.invalid', password: 'p' },
    },
  });

  it('accepts good data', () => {
    expect(parseS24Handoff(good()).p3.customerId).toBe(id(31));
  });

  it.each([
    ['missing field', (h: ReturnType<typeof good>) => delete (h as Partial<typeof h>).sale],
    ['same phone', (h: ReturnType<typeof good>) => (h.p2.phone = h.p1.phone)],
    ['same uid', (h: ReturnType<typeof good>) => (h.p2.uidB = h.p2.uidA)],
    ['same host', (h: ReturnType<typeof good>) => (h.other.host = h.host)],
    ['same account', (h: ReturnType<typeof good>) => (h.accountA2 = h.accountA1)],
    ['bad uuid', (h: ReturnType<typeof good>) => (h.p3.customerId = 'nope')],
    ['bad phone', (h: ReturnType<typeof good>) => (h.p1.phone = '12345')],
  ])('rejects %s', (_name, mutate) => {
    const h = good();
    mutate(h);
    expect(() => parseS24Handoff(h)).toThrow('invalid S24 handoff');
  });
});
