import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PORTAL_CODE_ANCHOR } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  codeLines,
  codesFor,
  digitsOf,
  exhaustLookups,
  runS24Scenarios,
  writeLookups,
  type S24Handoff,
  type S24ScenarioIo,
} from './s24-e2e.scenarios.js';

const row = (uid: string, code: string, anchor = PORTAL_CODE_ANCHOR) =>
  JSON.stringify({ msgId: 'm', threadId: uid, text: `${anchor} ${code}. Het han.` });
const tmp = () => mkdtempSync(join(tmpdir(), 's24-scn-'));

describe('portal code files', () => {
  it('reads codes per uid in order, ignores lines without the anchor', () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'portal-codes.jsonl'),
      [
        row('X', '111111'),
        row('Y', '222222'),
        'garbage',
        row('X', '333333'),
        row('Z', '444444', 'khac'),
      ].join('\n'),
    );
    expect(codesFor(dir, 'X')).toEqual(['111111', '333333']);
    expect(codesFor(dir, 'Y')).toEqual(['222222']);
    expect(codeLines(dir)).toHaveLength(3);
  });
  it('returns [] when the file is missing and accepts NFD text', () => {
    const dir = tmp();
    expect(codeLines(dir)).toEqual([]);
    writeFileSync(
      join(dir, 'portal-codes.jsonl'),
      row('X', '555555', PORTAL_CODE_ANCHOR.normalize('NFD')),
    );
    expect(codesFor(dir, 'X')).toEqual(['555555']);
  });
  it('writes lookups atomically with 84 keys, and {} for an empty map', () => {
    const dir = tmp();
    expect(digitsOf('0900000123')).toBe('84900000123');
    writeLookups(dir, { [digitsOf('0900000123')]: { uid: 'u', globalId: 'g' } });
    expect(JSON.parse(readFileSync(join(dir, 'lookups.json'), 'utf8'))).toEqual({
      '84900000123': { uid: 'u', globalId: 'g' },
    });
    expect(existsSync(join(dir, 'lookups.json.tmp'))).toBe(false);
    writeLookups(dir, {});
    expect(JSON.parse(readFileSync(join(dir, 'lookups.json'), 'utf8'))).toEqual({});
  });
});

describe('exhaustLookups', () => {
  const opts = { min: 20, max: 35, deadlineMs: 300_000, now: Date.now };
  it('returns the refused call number, strictly sequential', async () => {
    let n = 0;
    let busy = false;
    const r = await exhaustLookups(async () => {
      expect(busy).toBe(false);
      busy = true;
      await Promise.resolve();
      busy = false;
      return { status: ++n <= 27 ? 'failed' : 'rate_limited' };
    }, opts);
    expect(r).toEqual({ calls: 28 });
  });
  it('throws when refused too early, never refused, not connected or too slow', async () => {
    let n = 0;
    await expect(
      exhaustLookups(async () => ({ status: ++n === 5 ? 'rate_limited' : 'found' }), opts),
    ).rejects.toThrow('too early');
    await expect(exhaustLookups(async () => ({ status: 'failed' }), opts)).rejects.toThrow();
    await expect(exhaustLookups(async () => ({ status: 'not_connected' }), opts)).rejects.toThrow();
    let t = 0;
    await expect(
      exhaustLookups(async () => ({ status: 'failed' }), { ...opts, now: () => (t += 200_000) }),
    ).rejects.toThrow('deadline');
  });
});

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const handoff = {
  tenantId: ID(1),
  host: 'a.spa.localhost',
  accountA1: ID(2),
  accountA2: ID(3),
  p1: { phone: '0900000001', uid: 'uid-1' },
  p2: { phone: '0900000002', uidA: 'uid-a', uidB: 'uid-b' },
  owner: { login: 'owner-a', password: 'pw-a' },
  other: { tenantId: ID(4), host: 'b.spa.localhost', owner: { login: 'x', password: 'y' } },
} as unknown as S24Handoff;

function fake(opts: { freshLookup?: boolean; noResetCode?: boolean; staleSender?: boolean } = {}) {
  const dir = tmp();
  const d1 = join(dir, handoff.accountA1);
  const d2 = join(dir, handoff.accountA2);
  mkdirSync(d1);
  mkdirSync(d2);
  const settings = {
    version: 1,
    enabled: true,
    displayName: 'Spa A',
    intro: null,
    primaryColor: '#112233',
    showPrices: true,
    senderChannelAccountId: handoff.accountA1 as string,
    visitReminderText: null,
    consentTextVersion: null,
    termsVersion: 's24-terms-1',
    clinicalDefaultPhotosVisible: false,
    clinicalDefaultNotesVisible: false,
    logoUrl: null,
    coverUrl: null,
  };
  const senders: string[] = [];
  const codeSenders: Record<string, string> = {};
  const starts: { host: string; purpose: string }[] = [];
  const sleeps: number[] = [];
  const purposes: Record<string, string> = {};
  let q = 0;
  const io: S24ScenarioIo = {
    controlDir: dir,
    call: async (host, method, path, body, token) => {
      const b = (body ?? {}) as { phone?: string; purpose?: string; code?: string };
      if (path === '/auth/login') return { status: 200, body: { accessToken: 't' }, cookies: [] };
      if (path === '/portal-settings') {
        if (token !== 't') return { status: 401, body: null, cookies: [] };
        if (method === 'PUT') {
          const next = body as { senderChannelAccountId: string; version: number };
          Object.assign(settings, next, { version: next.version + 1 });
          senders.push(next.senderChannelAccountId);
        }
        return { status: 200, body: { settings: { ...settings } }, cookies: [] };
      }
      if (path === '/portal/auth/start') {
        starts.push({ host, purpose: b.purpose ?? '' });
        const sender = settings.senderChannelAccountId;
        // A1 keeps p2 -> uid-a in its RAM cache; only A2 does a fresh lookup that finds uid-b.
        const uid =
          b.phone === handoff.p1.phone
            ? 'uid-1'
            : sender === handoff.accountA2 && !opts.staleSender
              ? 'uid-b'
              : 'uid-a';
        purposes[uid] = b.purpose ?? '';
        codeSenders[uid] = sender;
        if (!(opts.noResetCode && b.purpose === 'reset'))
          appendFileSync(
            join(sender === handoff.accountA2 ? d2 : d1, 'portal-codes.jsonl'),
            `${row(uid, String(100000 + starts.length))}\n`,
          );
        return { status: 202, body: null, cookies: [] };
      }
      if (path === '/portal/auth/verify') {
        const bad = b.code === '100003' || host === handoff.other.host;
        return bad
          ? { status: 400, body: { code: 'PORTAL_PROOF_INVALID' }, cookies: [] }
          : { status: 200, body: { ticket: 't'.repeat(43) }, cookies: [] };
      }
      if (path === '/portal/auth/register')
        return { status: 204, body: null, cookies: ['spa_portal=x; Path=/'] };
      if (method === 'GET') return { status: 200, body: {}, cookies: [] };
      return { status: 204, body: null, cookies: [] };
    },
    codeRows: async () => starts.length,
    codeOfUid: async (_t, uid) => ({
      lookupAt: uid === 'uid-1' && purposes[uid] === 'reset' && opts.freshLookup ? 'L1' : 'L0',
      sender: codeSenders[uid] ?? handoff.accountA1,
      purpose: purposes[uid] ?? '',
    }),
    lookup: async () => ({ status: ++q < 24 ? 'failed' : 'rate_limited' }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    until: async (probe) => {
      const v = await probe();
      if (typeof v === 'string') throw new Error(v);
      return v;
    },
    say: () => undefined,
    password: () => 'pw',
  };
  return { io, starts, sleeps, senders, d1, d2 };
}

describe('runS24Scenarios', () => {
  it('starts four codes on host A only and sleeps 62 s once', async () => {
    const f = fake();
    await runS24Scenarios(handoff, f.io);
    expect(f.starts).toHaveLength(4);
    expect(f.starts.every((s) => s.host === handoff.host)).toBe(true);
    expect(f.sleeps.filter((ms) => ms === 62_000)).toHaveLength(1);
  });
  it('sends the K2 second code through A2, then restores sender A1', async () => {
    const f = fake();
    await runS24Scenarios(handoff, f.io);
    expect(f.senders).toEqual([handoff.accountA2, handoff.accountA1]);
    expect(codesFor(f.d2, 'uid-b')).toHaveLength(1);
    expect(codesFor(f.d1, 'uid-b')).toEqual([]);
    expect(codesFor(f.d1, 'uid-a')).toHaveLength(1);
  });
  it('fails without leaking when the second code never reaches the new uid', async () => {
    const err = await runS24Scenarios(handoff, fake({ staleSender: true }).io).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain('K2 second');
    for (const secret of ['0900000002', 'uid-a', 'uid-b', 'owner-a', 'pw-a']) {
      expect(msg).not.toContain(secret);
    }
  });
  it('fails when the reset code does not reuse the first lookup', async () => {
    await expect(runS24Scenarios(handoff, fake({ freshLookup: true }).io)).rejects.toThrow(
      'K1 lookup not reused',
    );
  });
  it('fails when the reset sends no new code, without leaking identifiers', async () => {
    const err = await runS24Scenarios(handoff, fake({ noResetCode: true }).io).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    for (const secret of ['0900000001', '0900000002', 'uid-1', 'uid-a', 'uid-b', '1000']) {
      expect(msg).not.toContain(secret);
    }
  });
});
