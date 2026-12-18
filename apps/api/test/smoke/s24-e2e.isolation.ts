// DEV/TEST ONLY: the S24 isolation checks (K5b sender-bound lookup uid, staff of tenant B against
// tenant A, portal-code leak scan) and the cleanup. No DB or Redis here: everything comes in through
// `io`. Errors carry a short code only, never a phone, uid, code or body.
import { randomBytes, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { portalSettingsBodySchema } from '@spamkt/shared';
import {
  codeLines,
  codesFor,
  digitsOf,
  writeLookups,
  type S24Handoff,
  type S24ScenarioIo,
} from './s24-e2e.scenarios.js';

export interface S24VerifyIo extends Pick<
  S24ScenarioIo,
  'call' | 'sleep' | 'until' | 'say' | 'controlDir' | 'codeOfUid'
> {
  /** Rows of channel_events_raw, messages and audit_logs holding any of the codes. */
  leakCount: (tenantId: string, codes: string[]) => Promise<number>;
  maskedEchoes: (tenantId: string) => Promise<{ anchored: number; unmasked: number }>;
}

/** Postgres regex: the code as a whole run of digits (never next to another digit or hex digit: longer numbers, uuids). */
export function leakPattern(code: string): string {
  if (!/^\d{6}$/.test(code)) throw new Error('leak pattern shape');
  return `(^|[^0-9A-Fa-f])${code}([^0-9A-Fa-f]|$)`;
}

const fail = (code: string): never => {
  throw new Error(code);
};

export async function runS24Verify(h: S24Handoff, io: S24VerifyIo): Promise<void> {
  const A = h.tenantId;
  const d1 = join(io.controlDir, h.accountA1);
  const d2 = join(io.controlDir, h.accountA2);
  const expectStatus = async (label: string, r: Promise<{ status: number }>, status: number) => {
    const reply = await r;
    if (reply.status !== status) fail(`${label} status ${reply.status}`);
    return reply as { status: number; body?: unknown };
  };
  const login = async (label: string, host: string, who: { login: string; password: string }) => {
    const r = await expectStatus(
      label,
      io.call(host, 'POST', '/auth/login', { identifier: who.login, password: who.password }),
      200,
    );
    const token = String((r.body as { accessToken?: unknown } | null)?.accessToken ?? '');
    return token || fail(`${label} no token`);
  };
  const tokenA = await login('owner A login', h.host, h.owner);
  const tokenB = await login('owner B login', h.other.host, h.other.owner);
  let restore: unknown;
  let moved = false;
  const putSender = async (settings: unknown, sender: string) => {
    const parsed = portalSettingsBodySchema.strip().safeParse(settings);
    const current = parsed.success ? parsed.data : fail('K5b settings shape');
    return io.call(
      h.host,
      'PUT',
      '/portal-settings',
      { ...current, senderChannelAccountId: sender },
      tokenA,
    );
  };
  try {
    // K5b: the lookup uid is bound to the sending account; a new sender looks the phone up again.
    const n1 = codesFor(d1, h.p1.uid).length;
    const view = await expectStatus(
      'K5b settings',
      io.call(h.host, 'GET', '/portal-settings', undefined, tokenA),
      200,
    );
    const original = (view.body as { settings?: unknown } | null)?.settings;
    restore = original;
    moved = true;
    const moveReply = await expectStatus('K5b sender A2', putSender(original, h.accountA2), 200);
    // the PUT raised the settings version: the restore must carry the new one
    const after = (moveReply.body as { settings?: unknown } | null)?.settings;
    if (after !== undefined) restore = after;
    const uidX = `s24-${randomBytes(6).toString('hex')}`;
    writeLookups(d2, { [digitsOf(h.p1.phone)]: { uid: uidX, globalId: `g-${uidX}` } });
    await expectStatus(
      'K5b start',
      io.call(h.host, 'POST', '/portal/auth/start', { phone: h.p1.phone, purpose: 'reset' }),
      202,
    );
    await io.until<{ ok: true }>(
      async () => (codesFor(d2, uidX).length === 1 ? { ok: true } : 'K5b no code at A2'),
      30_000,
    );
    if (codesFor(d1, h.p1.uid).length !== n1) fail('K5b code went to A1');
    if (codesFor(d2, h.p1.uid).length !== 0) fail('K5b old uid used at A2');
    const row = await io.codeOfUid(A, uidX);
    if (!row || row.purpose !== 'reset' || row.sender !== h.accountA2 || row.lookupAt === null)
      fail('K5b code row');
    io.say('s24 K5b');

    // Staff of tenant B against data of tenant A: 404, and the same read as A's owner works.
    const crossB = (label: string, method: 'GET' | 'POST', path: string, body?: unknown) =>
      expectStatus(label, io.call(h.other.host, method, path, body, tokenB), 404);
    await crossB('cross portal', 'GET', `/customers/${h.p3.customerId}/portal`);
    await crossB('cross code', 'POST', `/conversations/${h.p3.conversationId}/portal-code`, {
      purpose: 'register',
      confirmedCustomerId: h.p3.customerId,
    });
    await crossB(
      'cross reveal',
      'POST',
      `/customers/${h.p3.customerId}/portal/code/${randomUUID()}/reveal`,
    );
    await crossB('cross conversation', 'GET', `/conversations/${h.p3.conversationId}`);
    await expectStatus(
      'own portal',
      io.call(h.host, 'GET', `/customers/${h.p3.customerId}/portal`, undefined, tokenA),
      200,
    );
    io.say('s24 cross-tenant');

    // Leak scan: no portal code in the raw events, messages or audit logs; our echoes are masked.
    const codes = [...codeLines(d1), ...codeLines(d2)].map((c) => c.code);
    if (codes.length < 5) fail('too few codes to scan');
    // wait until every code has its masked echo stored, then check: otherwise the scan can run
    // before the echo of the last code exists
    await io.until<{ ok: true }>(async () => {
      const e = await io.maskedEchoes(A);
      return e.anchored >= codes.length ? { ok: true } : 'no masked echo yet';
    }, 15_000);
    if ((await io.maskedEchoes(A)).unmasked !== 0) fail('unmasked echo stored');
    if ((await io.leakCount(A, codes)) !== 0) fail('code found in the stored data');
    io.say('s24 leak scan', `${codes.length} codes`);
  } finally {
    // Best effort, each step on its own: put the sender back, remove both accounts, the control
    // files and the allowlists.
    if (moved && restore !== undefined)
      await putSender(restore, h.accountA1).catch(() => undefined);
    for (const id of [h.accountA2, h.accountA1])
      await io
        .call(h.host, 'DELETE', `/channel-accounts/${id}`, undefined, tokenA)
        .catch(() => undefined);
    for (const d of [d1, d2])
      for (const f of ['portal-codes.jsonl', 'lookups.json', 'profiles.json'])
        try {
          rmSync(join(d, f), { force: true });
        } catch {
          /* best effort */
        }
    for (const t of [h.tenantId, h.other.tenantId])
      try {
        rmSync(join(io.controlDir, 'allow', t), { force: true });
      } catch {
        /* best effort */
      }
  }
}
