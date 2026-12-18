// DEV/TEST ONLY: the S24 API scenarios (K1 code reuse, K2 new Zalo, K5a tenant proof isolation and
// the lookup quota) through the real stack. No DB or Redis here: everything comes in through `io`.
// Errors carry a short code only, never a phone, uid, code or body.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PORTAL_CODE_ANCHOR,
  PORTAL_SESSION_COOKIE,
  portalSettingsBodySchema,
} from '@spamkt/shared';
import type { parseS24Handoff } from './s24-e2e.fixture.js';

export type S24Handoff = ReturnType<typeof parseS24Handoff>;
type Reply = { status: number; body: unknown; cookies: string[] };

export interface S24ScenarioIo {
  call: (
    host: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    token?: string,
    headers?: Record<string, string>,
  ) => Promise<Reply>;
  codeRows: (tenantId: string) => Promise<number>;
  codeOfUid: (
    tenantId: string,
    uid: string,
  ) => Promise<{ lookupAt: string | null; sender: string; purpose: string } | undefined>;
  lookup: (tenantId: string, accountId: string, e164: string) => Promise<{ status: string }>;
  sleep: (ms: number) => Promise<void>;
  until: <T>(probe: () => Promise<T | string>, ms?: number) => Promise<T>;
  say: (step: string, detail?: string) => void;
  password: () => string;
  controlDir: string;
}

export const digitsOf = (national: string) => `84${national.slice(1)}`;

/** Every portal code the fake SDK sent: the recipient uid and the six digits after the anchor. */
export function codeLines(dir: string): { uid: string; code: string }[] {
  const file = join(dir, 'portal-codes.jsonl');
  if (!existsSync(file)) return [];
  const out: { uid: string; code: string }[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row: { threadId?: unknown; text?: unknown };
    try {
      row = JSON.parse(line) as typeof row;
    } catch {
      continue;
    }
    if (typeof row.threadId !== 'string' || typeof row.text !== 'string') continue;
    const text = row.text.normalize('NFC');
    const at = text.indexOf(PORTAL_CODE_ANCHOR);
    if (at < 0) continue;
    const code = /\d{6}/.exec(text.slice(at + PORTAL_CODE_ANCHOR.length))?.[0];
    if (code) out.push({ uid: row.threadId, code });
  }
  return out;
}

export const codesFor = (dir: string, uid: string): string[] =>
  codeLines(dir)
    .filter((l) => l.uid === uid)
    .map((l) => l.code);

export function writeLookups(dir: string, map: Record<string, { uid: string; globalId: string }>) {
  const file = join(dir, 'lookups.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(map));
  renameSync(`${file}.tmp`, file);
}

/** Sequential lookups until the provider refuses; returns the call number that was refused. */
export async function exhaustLookups(
  lookup: () => Promise<{ status: string }>,
  opts: { min: number; max: number; deadlineMs: number; now: () => number },
): Promise<{ calls: number }> {
  const start = opts.now();
  for (let calls = 1; calls <= opts.max; calls++) {
    if (opts.now() - start > opts.deadlineMs) throw new Error('quota deadline');
    const { status } = await lookup();
    if (status === 'rate_limited') {
      if (calls < opts.min) throw new Error('quota refused too early');
      return { calls };
    }
    if (status === 'not_connected') throw new Error('quota not connected');
  }
  throw new Error('quota never refused');
}

const fail = (code: string): never => {
  throw new Error(code);
};

export async function runS24Scenarios(h: S24Handoff, io: S24ScenarioIo): Promise<void> {
  const A = h.tenantId;
  const d1 = join(io.controlDir, h.accountA1);
  const uid1 = h.p1.uid;
  const post = (host: string, path: string, body: unknown) => io.call(host, 'POST', path, body);
  const expectStatus = async (label: string, r: Promise<Reply>, status: number) => {
    const reply = await r;
    if (reply.status !== status) fail(`${label} status ${reply.status}`);
    return reply;
  };
  const proofInvalid = (label: string, r: Reply) => {
    if (r.status !== 400 || (r.body as { code?: unknown } | null)?.code !== 'PORTAL_PROOF_INVALID')
      fail(`${label} status ${r.status}`);
  };
  const start = (p: string, purpose: string) =>
    expectStatus(
      `${purpose} start`,
      post(h.host, '/portal/auth/start', { phone: p, purpose }),
      202,
    );
  // until() treats any string as "not ready", so a ready result is wrapped in an object.
  const waitCodes = async (uid: string, n: number, label: string, dir = d1) =>
    (
      await io.until<{ code: string }>(async () => {
        const codes = codesFor(dir, uid);
        return codes.length === n
          ? { code: codes[n - 1] as string }
          : `${label} codes ${codes.length}`;
      }, 30_000)
    ).code;
  const verify = async (p: string, purpose: string, code: string, host = h.host) =>
    post(host, '/portal/auth/verify', { phone: p, purpose, code });
  const ticketOf = (label: string, r: Reply) => {
    const ticket = String((r.body as { ticket?: unknown } | null)?.ticket ?? '');
    if (ticket.length !== 43) fail(`${label} ticket shape`);
    return ticket;
  };

  // K1: the same Zalo user, a second code reuses the first lookup.
  const k1 = Date.now();
  await start(h.p1.phone, 'register');
  const code1 = await waitCodes(uid1, 1, 'K1 register');
  const first = await io.codeOfUid(A, uid1);
  if (
    !first ||
    first.lookupAt === null ||
    first.sender !== h.accountA1 ||
    first.purpose !== 'register'
  )
    fail('K1 first code row');
  const l0 = first?.lookupAt;
  const verified = await expectStatus('K1 verify', verify(h.p1.phone, 'register', code1), 200);
  const password = io.password();
  const registered = await post(h.host, '/portal/auth/register', {
    ticket: ticketOf('K1', verified),
    fullName: 'S24 Khach',
    password,
    termsVersion: 's24-terms-1',
    acceptTerms: true,
  });
  if (registered.status !== 204) fail(`K1 register status ${registered.status}`);
  const session = registered.cookies
    .map((c) => c.split(';')[0] ?? '')
    .find((c) => c.startsWith(`${PORTAL_SESSION_COOKIE}=`));
  if (!session) fail('K1 no session cookie');
  await expectStatus(
    'K1 me',
    io.call(h.host, 'GET', '/portal/me', undefined, undefined, { cookie: session as string }),
    200,
  );

  writeLookups(d1, { [digitsOf(h.p2.phone)]: { uid: h.p2.uidA, globalId: `g-${h.p2.uidA}` } });
  await start(h.p1.phone, 'reset');
  const code2 = await waitCodes(uid1, 2, 'K1 reset');
  const second = await io.codeOfUid(A, uid1);
  if (!second || second.purpose !== 'reset' || second.sender !== h.accountA1)
    fail('K1 reset code row');
  if (second?.lookupAt !== l0) fail('K1 lookup not reused');
  const resetProof = await expectStatus('K1 reset verify', verify(h.p1.phone, 'reset', code2), 200);
  const pw2 = io.password();
  await expectStatus(
    'K1 reset',
    post(h.host, '/portal/auth/reset', { ticket: ticketOf('K1 reset', resetProof), password: pw2 }),
    204,
  );
  const n0 = await io.codeRows(A);
  const lines0 = codesFor(d1, uid1).length;
  await expectStatus(
    'K1 login',
    post(h.host, '/portal/auth/login', { phone: h.p1.phone, password: pw2 }),
    204,
  );
  await io.sleep(3000);
  if ((await io.codeRows(A)) !== n0 || codesFor(d1, uid1).length !== lines0)
    fail('K1 login sent a code');
  io.say('s24 K1', `${Math.round((Date.now() - k1) / 1000)} s`);

  // K2: the same phone on a new Zalo user; the old code stops working.
  const k2 = Date.now();
  const { uidA, uidB } = h.p2;
  await start(h.p2.phone, 'register');
  const m1 = await waitCodes(uidA, 1, 'K2 first');
  // The gateway caches a found lookup in RAM for 10 minutes per sender, so the second start goes
  // through the second Zalo of the spa (cold cache): the real lookup now returns the new user.
  const d2 = join(io.controlDir, h.accountA2);
  writeLookups(d2, { [digitsOf(h.p2.phone)]: { uid: uidB, globalId: `g-${uidB}` } });
  const login = await expectStatus(
    'K2 owner login',
    post(h.host, '/auth/login', { identifier: h.owner.login, password: h.owner.password }),
    200,
  );
  const token = String((login.body as { accessToken?: unknown } | null)?.accessToken ?? '');
  if (!token) fail('K2 owner token');
  const putSender = async (label: string, settings: unknown, sender: string) => {
    const parsed = portalSettingsBodySchema.strip().safeParse(settings);
    const current = parsed.success ? parsed.data : fail(`${label} settings shape`);
    const r = await expectStatus(
      label,
      io.call(
        h.host,
        'PUT',
        '/portal-settings',
        {
          ...current,
          enabled: true,
          senderChannelAccountId: sender,
          termsVersion: 's24-terms-1',
        },
        token,
      ),
      200,
    );
    return (r.body as { settings?: unknown } | null)?.settings;
  };
  const view = await expectStatus(
    'K2 settings',
    io.call(h.host, 'GET', '/portal-settings', undefined, token),
    200,
  );
  const moved = await putSender(
    'K2 sender A2',
    (view.body as { settings?: unknown } | null)?.settings,
    h.accountA2,
  );
  await io.sleep(62_000); // resend_after of the remote code is 60 s
  await start(h.p2.phone, 'register');
  const m2 = await waitCodes(uidB, 1, 'K2 second', d2);
  if (codesFor(d1, uidA).length !== 1) fail('K2 old uid got a second code');
  const row = await io.codeOfUid(A, uidB);
  if (!row || row.lookupAt === null || row.sender !== h.accountA2) fail('K2 second code row');
  proofInvalid('K2 old code', await verify(h.p2.phone, 'register', m1));
  io.say('s24 K2', `${Math.round((Date.now() - k2) / 1000)} s`);

  // K5a: tenant B cannot use a proof of tenant A; A still can.
  proofInvalid('K5a other tenant', await verify(h.p2.phone, 'register', m2, h.other.host));
  await expectStatus('K5a own tenant', verify(h.p2.phone, 'register', m2), 200);
  await putSender('K2 sender A1', moved, h.accountA1);
  io.say('s24 K5a');

  // Quota: sequential lookups of numbers outside lookups.json until the provider refuses.
  const q = Date.now();
  const { calls } = await exhaustLookups(
    () =>
      io.lookup(
        A,
        h.accountA1,
        `+1650253${String(Math.floor(Math.random() * 10_000)).padStart(4, '0')}`,
      ),
    { min: 20, max: 35, deadlineMs: 300_000, now: Date.now },
  );
  io.say('s24 quota', `refused at call ${calls} in ${Math.round((Date.now() - q) / 1000)} s`);
}
