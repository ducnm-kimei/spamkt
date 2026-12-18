import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PORTAL_CODE_ANCHOR } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { leakPattern, runS24Verify, type S24VerifyIo } from './s24-e2e.isolation.js';
import type { S24Handoff } from './s24-e2e.scenarios.js';

describe('leakPattern', () => {
  const re = (c: string) => new RegExp(leakPattern(c));
  it('matches a whole run of six digits', () => {
    expect(re('123456').test('a 123456.')).toBe(true);
    expect(re('123456').test('"123456"')).toBe(true);
    expect(re('123456').test('123456')).toBe(true);
    expect(re('123456').test('x 123456')).toBe(true);
  });
  it('does not match inside longer numbers or uuids', () => {
    expect(re('123456').test('1234567')).toBe(false);
    expect(re('123456').test('x0123456')).toBe(false);
    expect(re('123456').test('00000000-0000-4000-8000-123456789012')).toBe(false);
    expect(re('123456').test('a123456b')).toBe(false);
  });
  it('throws for anything but six digits', () => {
    expect(() => leakPattern('12345')).toThrow();
    expect(() => leakPattern('abcdef')).toThrow();
  });
});

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const handoff = {
  tenantId: ID(1),
  host: 'a.spa.localhost',
  accountA1: ID(2),
  accountA2: ID(3),
  p1: { phone: '0900000001', uid: 'uid-1' },
  p3: { phone: '0900000003', uid: 'uid-3', conversationId: ID(5), customerId: ID(6) },
  owner: { login: 'owner-a', password: 'pw-a' },
  other: { tenantId: ID(4), host: 'b.spa.localhost', owner: { login: 'x', password: 'y' } },
} as unknown as S24Handoff;

const settings = {
  version: 1,
  enabled: true,
  displayName: 'Spa A',
  intro: null,
  primaryColor: '#112233',
  showPrices: true,
  senderChannelAccountId: ID(2),
  visitReminderText: null,
  consentTextVersion: null,
  termsVersion: 's24-terms-1',
  clinicalDefaultPhotosVisible: false,
  clinicalDefaultNotesVisible: false,
  logoUrl: null,
  coverUrl: null,
};

const line = (uid: string, code: string) =>
  `${JSON.stringify({ threadId: uid, text: `${PORTAL_CODE_ANCHOR} ${code}. Het han.` })}\n`;

type Opts = {
  crossStatus?: number;
  startToA1?: boolean;
  noCodeAtA2?: boolean;
  leaks?: number;
  fewCodes?: boolean;
  unmasked?: number;
  anchored?: number;
  throwAtSettings?: boolean;
  deleteThrows?: boolean;
};

function fake(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 's24-iso-'));
  const d1 = join(dir, handoff.accountA1);
  const d2 = join(dir, handoff.accountA2);
  mkdirSync(d1);
  mkdirSync(d2);
  mkdirSync(join(dir, 'allow'));
  appendFileSync(join(dir, 'allow', handoff.tenantId), '');
  appendFileSync(join(dir, 'allow', handoff.other.tenantId), '');
  appendFileSync(join(d1, 'portal-codes.jsonl'), line('uid-1', '111111') + line('uid-1', '222222'));
  if (!o.fewCodes)
    appendFileSync(
      join(d2, 'portal-codes.jsonl'),
      line('uid-2', '333333') + line('uid-2', '444444'),
    );
  const calls: string[] = [];
  const sender = { id: handoff.accountA1, version: 1 };
  let uidX = '';
  const io: S24VerifyIo = {
    controlDir: dir,
    sleep: async () => undefined,
    say: () => undefined,
    until: async (probe) => {
      const r = await probe();
      if (typeof r === 'string') throw new Error(`timeout: ${r}`);
      return r;
    },
    codeOfUid: async () => ({ lookupAt: 'now', sender: sender.id, purpose: 'reset' }),
    leakCount: async (_t, codes) => {
      expect(codes.length).toBe(5);
      return o.leaks ?? 0;
    },
    maskedEchoes: async () => ({ anchored: o.anchored ?? 5, unmasked: o.unmasked ?? 0 }),
    call: async (host, method, path, body, token) => {
      calls.push(`${method} ${host === handoff.host ? 'A' : 'B'} ${path}`);
      const b = (body ?? {}) as Record<string, string>;
      if (path === '/auth/login')
        return { status: 200, body: { accessToken: `t-${host}` }, cookies: [] };
      if (path === '/portal-settings' && method === 'GET') {
        if (o.throwAtSettings) throw new Error('boom');
        return {
          status: 200,
          body: {
            settings: { ...settings, version: sender.version, senderChannelAccountId: sender.id },
          },
          cookies: [],
        };
      }
      if (path === '/portal-settings') {
        if ((body as { version?: number }).version !== sender.version)
          return { status: 409, body: null, cookies: [] };
        sender.id = b.senderChannelAccountId ?? '';
        sender.version += 1;
        return {
          status: 200,
          body: {
            settings: { ...settings, version: sender.version, senderChannelAccountId: sender.id },
          },
          cookies: [],
        };
      }
      if (path === '/portal/auth/start') {
        uidX = JSON.parse(
          // the verifier wrote lookups.json for A2 before calling start
          readFileSync(join(d2, 'lookups.json'), 'utf8'),
        )['84900000001'].uid as string;
        if (!o.noCodeAtA2) appendFileSync(join(d2, 'portal-codes.jsonl'), line(uidX, '555555'));
        if (o.startToA1) appendFileSync(join(d1, 'portal-codes.jsonl'), line('uid-1', '666666'));
        return { status: 202, body: null, cookies: [] };
      }
      if (method === 'DELETE') {
        if (o.deleteThrows) throw new Error('delete boom');
        return { status: 204, body: null, cookies: [] };
      }
      if (path.startsWith('/customers/') && token === `t-${handoff.host}`)
        return { status: 200, body: {}, cookies: [] };
      return { status: o.crossStatus ?? 404, body: null, cookies: [] };
    },
  };
  return { io, calls, dir, d1, d2, sender };
}

describe('runS24Verify', () => {
  it('runs login, K5b, cross-tenant calls, leak scan, cleanup in order', async () => {
    const { io, calls, dir, d1, d2, sender } = fake();
    await runS24Verify(handoff, io);
    const idx = (re: RegExp) => calls.findIndex((c) => re.test(c));
    expect(calls.slice(0, 2)).toEqual(['POST A /auth/login', 'POST B /auth/login']);
    expect(idx(/PUT A \/portal-settings/)).toBeGreaterThan(1);
    expect(calls.filter((c) => c.endsWith('/portal/auth/start'))).toHaveLength(1);
    const cross = calls.filter((c) => c.startsWith('GET B') || c.startsWith('POST B /c'));
    expect(cross).toHaveLength(4);
    expect(idx(/GET A \/customers/)).toBeGreaterThan(idx(/B .*reveal/));
    expect(calls.filter((c) => c.startsWith('DELETE A /channel-accounts/'))).toHaveLength(2);
    for (const d of [d1, d2]) expect(existsSync(join(d, 'portal-codes.jsonl'))).toBe(false);
    expect(existsSync(join(d2, 'lookups.json'))).toBe(false);
    expect(existsSync(join(dir, 'allow', handoff.tenantId))).toBe(false);
    expect(existsSync(join(dir, 'allow', handoff.other.tenantId))).toBe(false);
    expect(sender.id).toBe(handoff.accountA1);
    expect(sender.version).toBe(3);
  });

  it('throws when a tenant B call is not 404, or K5b misbehaves', async () => {
    await expect(runS24Verify(handoff, fake({ crossStatus: 200 }).io)).rejects.toThrow('cross');
    await expect(runS24Verify(handoff, fake({ startToA1: true }).io)).rejects.toThrow('K5b');
    await expect(runS24Verify(handoff, fake({ noCodeAtA2: true }).io)).rejects.toThrow('timeout');
  });

  it('throws on leaks without printing a code, on too few codes, on unmasked echoes', async () => {
    const err = await runS24Verify(handoff, fake({ leaks: 1 }).io).catch((e: Error) => e);
    expect((err as Error).message).toBe('code found in the stored data');
    expect((err as Error).message).not.toMatch(/\d{6}/);
    await expect(runS24Verify(handoff, fake({ fewCodes: true, leaks: 0 }).io)).rejects.toThrow();
    await expect(runS24Verify(handoff, fake({ unmasked: 1 }).io)).rejects.toThrow('unmasked');
    await expect(runS24Verify(handoff, fake({ anchored: 4 }).io)).rejects.toThrow('timeout');
  });

  it('cleans up after a failure and a failing DELETE does not block the rest', async () => {
    const a = fake({ throwAtSettings: true });
    await expect(runS24Verify(handoff, a.io)).rejects.toThrow('boom');
    expect(a.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(2);
    expect(existsSync(join(a.d1, 'portal-codes.jsonl'))).toBe(false);
    const b = fake({ deleteThrows: true });
    await runS24Verify(handoff, b.io);
    expect(b.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(2);
    expect(existsSync(join(b.dir, 'allow', handoff.tenantId))).toBe(false);
  });
});
