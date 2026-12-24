// Session IPC contracts: account scope at every depth, credentials only in their own messages,
// bounded and expiring QR codes, validated quota snapshots, and request/reply correlation. A
// rejection never echoes the message (credentials, QR images, message text).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_RESTORED_STARTS, parseQuotaSnapshot } from '../channel/send-limits.js';
import type { ZaloCredentials } from './credentials-schema.js';
import {
  ANSWERED_TTL_MS,
  AnsweredRequests,
  assertIpcScope,
  IpcError,
  type IpcTimers,
  MAX_ANSWERED_REQUESTS,
  LATE_SEND_TTL_MS,
  MAX_LATE_SENDS,
  MAX_PENDING_REQUESTS,
  MAX_QUOTA_SKEW_MS,
  MAX_QR_IMAGE_CHARS,
  MAX_QR_TTL_MS,
  parseChildMessage,
  parseSupervisorMessage,
  PendingRequests,
  type QuotaRequest,
  reservationTime,
} from './ipc.js';

const T = '0199f000-0000-7000-8000-000000000001';
const T2 = '0199f000-0000-7000-8000-000000000002';
const A = '0199f000-0000-7000-8000-0000000000a1';
const B = '0199f000-0000-7000-8000-0000000000b2';
const SCOPE = { tenantId: T, channelAccountId: A };
const IDENTITY = { selfUid: 'login-self', displayName: 'Login Name' };
const CREDS: ZaloCredentials = {
  imei: 'IMEI-SENTINEL',
  userAgent: 'Mozilla/5.0 test',
  cookie: [{ key: 'zpw_sek', value: 'COOKIE-SENTINEL', domain: 'chat.zalo.me' }],
};
const SECRETS = ['IMEI-SENTINEL', 'COOKIE-SENTINEL', 'zpw_sek'];
const REQ = '0199f000-0000-7000-8000-0000000000e5';
const EXT = '0199f000-0000-7000-8000-0000000000d4';
const COMMAND = {
  ...SCOPE,
  externalMessageId: EXT,
  origin: 'staff',
  priority: 'manual',
  threadType: 'user',
  threadId: '123',
  content: { type: 'text', text: 'Chào chị' },
  quoteMsgId: null,
};
const QUOTA = { sends: [1_760_000_000_000], bulk: [], lookups: [1_760_000_000_001] };
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const NOW = Date.parse('2026-10-20T03:00:00.000Z');
const inMs = (ms: number) => new Date(NOW + ms).toISOString();
const sent = (externalMessageId = EXT) => ({
  status: 'sent',
  ...SCOPE,
  externalMessageId,
  externalEventId: '9001',
  cliMsgId: null,
  sentAt: inMs(0),
});

/** The IpcError `fn` throws; its text never holds any of `secrets`. */
function ipcError(fn: () => unknown, secrets: readonly string[] = []): IpcError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(IpcError);
    const text = `${String(err)} ${JSON.stringify(err)} ${(err as Error).stack}`;
    for (const s of secrets) expect(text).not.toContain(s);
    return err as IpcError;
  }
  throw new Error('expected an IpcError');
}

describe('session IPC', () => {
  const AT = inMs(0);
  const status = {
    ...SCOPE,
    state: 'connected',
    selfUid: null,
    reason: null,
    closeCode: null,
    lastProbeAt: AT,
    at: AT,
  };
  const account = { ...SCOPE, kind: 'zalo_personal' };

  it('passes credentials and the quota snapshot to the child in the start message', () => {
    const start = { type: 'start', ...SCOPE, account, credentials: CREDS, quota: null };
    expect(parseSupervisorMessage(start, SCOPE)).toEqual(start);
    const qr = { type: 'start', ...SCOPE, account, credentials: null, quota: QUOTA };
    expect(parseSupervisorMessage(qr, SCOPE)).toEqual(qr);
  });

  it('accepts status, credentials and stop messages of the expected account', () => {
    expect(parseChildMessage({ type: 'status', ...SCOPE, status }, SCOPE).type).toBe('status');
    const saved = { type: 'credentials', ...IDENTITY, ...SCOPE, credentials: CREDS };
    expect(parseChildMessage(saved, SCOPE)).toEqual(saved);
    expect(parseSupervisorMessage({ type: 'stop', ...SCOPE }, SCOPE).type).toBe('stop');
  });

  it('keeps a connected status without a probe answer (shared contract, owner 20/10)', () => {
    const unprobed = { type: 'status', ...SCOPE, status: { ...status, lastProbeAt: null } };
    expect(parseChildMessage(unprobed, SCOPE)).toMatchObject({ status: { lastProbeAt: null } });
  });

  it.each([
    ['credentials on a status message', { type: 'status', ...SCOPE, status, credentials: CREDS }],
    [
      'credentials with extra keys',
      { type: 'credentials', ...IDENTITY, ...SCOPE, credentials: { ...CREDS, x: 1 } },
    ],
    ['an unknown type', { type: 'eval', ...SCOPE }],
    ['no scope', { type: 'status', status }],
    ['a string', 'COOKIE-SENTINEL'],
  ])('rejects %s from a child', (_, raw) => {
    expect(ipcError(() => parseChildMessage(raw, SCOPE), SECRETS).code).toBe('IPC_INVALID');
  });

  it.each(['taken_over', 'blocked'])(
    'never loses a %s alert over extra status keys: they are stripped, the state kept',
    (state) => {
      const event = {
        ...status,
        state,
        type: 'status',
        cookie: 'COOKIE-SENTINEL',
        extra: { x: 1 },
      };
      const msg = parseChildMessage({ type: 'status', ...SCOPE, status: event }, SCOPE);
      expect(msg).toEqual({ type: 'status', ...SCOPE, status: { ...status, state } });
      expect(JSON.stringify(msg)).not.toContain('COOKIE-SENTINEL');
    },
  );

  it.each([
    ['envelope', { type: 'status', ...SCOPE, tenantId: T2, status }],
    ['status', { type: 'status', ...SCOPE, status: { ...status, channelAccountId: B } }],
    [
      'credentials',
      { type: 'credentials', ...IDENTITY, tenantId: T, channelAccountId: B, credentials: CREDS },
    ],
  ])('rejects another account in the %s scope', (_, raw) => {
    expect(ipcError(() => parseChildMessage(raw, SCOPE), SECRETS).code).toBe('IPC_SCOPE_MISMATCH');
  });

  it('matches scopes whatever their UUID case, and passes them on lowercased', () => {
    const upper = { tenantId: T.toUpperCase(), channelAccountId: A.toUpperCase() };
    const saved = { type: 'credentials', ...IDENTITY, ...upper, credentials: CREDS };
    expect(parseChildMessage(saved, SCOPE)).toEqual({ ...saved, ...SCOPE });
    const msg = parseChildMessage(
      { type: 'status', ...SCOPE, status: { ...status, ...upper } },
      upper,
    );
    expect(msg).toMatchObject({ ...SCOPE, status: SCOPE });
    const start = {
      type: 'start',
      ...SCOPE,
      account: { ...account, ...upper },
      credentials: null,
      quota: null,
    };
    expect(parseSupervisorMessage(start, upper)).toEqual({ ...start, account });
  });

  it('rejects a start for a kind the gateway does not run', () => {
    const start = {
      type: 'start',
      ...SCOPE,
      account: { ...account, kind: 'zalo_oa' },
      credentials: null,
      quota: null,
    };
    expect(ipcError(() => parseSupervisorMessage(start, SCOPE)).code).toBe('IPC_INVALID');
  });

  it("rejects a start or send for another tenant's account", () => {
    const start = {
      type: 'start',
      ...SCOPE,
      account: { ...account, tenantId: T2 },
      credentials: null,
      quota: null,
    };
    expect(ipcError(() => parseSupervisorMessage(start, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    const send = { type: 'send', ...SCOPE, requestId: REQ, command: { ...COMMAND, tenantId: T2 } };
    const err = ipcError(() => parseSupervisorMessage(send, SCOPE), ['Chào chị']);
    expect(err.code).toBe('IPC_SCOPE_MISMATCH');
    const own = { ...send, command: COMMAND };
    expect(parseSupervisorMessage(own, SCOPE).type).toBe('send');
  });

  it('checks tenantId and channelAccountId at every depth, and lowercases them', () => {
    const deep = (tenantId: string, channelAccountId = A) => ({
      ...SCOPE,
      command: { ...SCOPE, media: [{ ref: { tenantId, channelAccountId, href: 'x' } }] },
    });
    expect(ipcError(() => assertIpcScope(deep(T2), SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    expect(ipcError(() => assertIpcScope(deep(T, B), SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    const lone = { ...SCOPE, items: [[{ tenantId: T2 }]] }; // one key alone is checked too
    expect(ipcError(() => assertIpcScope(lone, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    ipcError(() => assertIpcScope({ ...SCOPE, x: { tenantId: 1 } }, SCOPE));
    const ok = deep(T.toUpperCase(), A.toUpperCase());
    assertIpcScope(ok, SCOPE);
    expect(ok.command.media[0]?.ref).toMatchObject(SCOPE);
  });

  it('treats credentials as opaque zca data, not a scope', () => {
    const cookie = [{ key: 'tenantId', value: 'x', tenantId: 'not-a-scope' }];
    const saved = { type: 'credentials', ...IDENTITY, ...SCOPE, credentials: { ...CREDS, cookie } };
    expect(parseChildMessage(saved, SCOPE)).toEqual(saved);
  });

  it('checks a nested `credentials` key: only the top-level start/credentials payload is opaque', () => {
    const nested = { ...SCOPE, command: { credentials: { tenantId: T2, channelAccountId: A } } };
    expect(ipcError(() => assertIpcScope(nested, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    const statusLike = { type: 'status', ...SCOPE, credentials: { tenantId: T2 } };
    expect(ipcError(() => assertIpcScope(statusLike, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    const deep = {
      type: 'credentials',
      ...IDENTITY,
      ...SCOPE,
      x: [{ credentials: { channelAccountId: B } }],
    };
    expect(ipcError(() => assertIpcScope(deep, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
  });
});

describe('QR messages', () => {
  const qr = (image = PNG, expiresAt = inMs(60_000)) => ({
    type: 'qr',
    ...SCOPE,
    image,
    expiresAt,
  });

  it('accepts a PNG QR that is still valid, and its end', () => {
    expect(parseChildMessage(qr(), SCOPE, NOW)).toEqual(qr());
    expect(parseChildMessage(qr(PNG, inMs(MAX_QR_TTL_MS)), SCOPE, NOW).type).toBe('qr');
    for (const reason of ['expired', 'scanned', 'declined']) {
      const cleared = { type: 'qr_cleared', ...SCOPE, reason };
      expect(parseChildMessage(cleared, SCOPE, NOW)).toEqual(cleared);
    }
  });

  it.each([
    ['over the size bound', PNG + 'A'.repeat(MAX_QR_IMAGE_CHARS)],
    ['not a PNG', Buffer.from('<svg>QR-SENTINEL</svg>').toString('base64')],
    ['not base64', `${PNG}<script>QR-SENTINEL</script>`],
    ['a data URL', `data:image/png;base64,${PNG}`],
    ['empty', ''],
  ])('rejects an image %s without echoing it', (_, image) => {
    const err = ipcError(() => parseChildMessage(qr(image), SCOPE, NOW), [PNG, 'QR-SENTINEL']);
    expect(err.code).toBe('IPC_INVALID');
  });

  it.each([
    ['already expired', inMs(0)],
    ['expired long ago', inMs(-60_000)],
    ['valid for longer than the bound', inMs(MAX_QR_TTL_MS + 1)],
  ])('rejects a QR %s without echoing it', (_, expiresAt) => {
    const err = ipcError(() => parseChildMessage(qr(PNG, expiresAt), SCOPE, NOW), [PNG]);
    expect(err.code).toBe('IPC_QR_EXPIRED');
  });

  it("rejects another account's QR, an unreadable expiry, an unknown end and extra keys", () => {
    const other = { ...qr(), channelAccountId: B };
    const err = ipcError(() => parseChildMessage(other, SCOPE, NOW), [PNG]);
    expect(err.code).toBe('IPC_SCOPE_MISMATCH');
    expect(ipcError(() => parseChildMessage(qr(PNG, 'soon'), SCOPE, NOW)).code).toBe('IPC_INVALID');
    const cleared = { type: 'qr_cleared', ...SCOPE, reason: 'stolen' };
    expect(ipcError(() => parseChildMessage(cleared, SCOPE, NOW)).code).toBe('IPC_INVALID');
    const extra = { ...qr(), credentials: CREDS };
    expect(ipcError(() => parseChildMessage(extra, SCOPE, NOW), SECRETS).code).toBe('IPC_INVALID');
  });
});

describe('profile IPC', () => {
  const request = { type: 'profile_request', ...SCOPE, requestId: REQ, uid: 'u1' };
  const result = { type: 'profile_result', ...SCOPE, requestId: REQ, reply: { status: 'missing' } };
  it('validates both directions, including scope and strict replies', () => {
    expect(parseSupervisorMessage(request, SCOPE)).toEqual(request);
    expect(parseChildMessage(result, SCOPE)).toEqual(result);
    expect(ipcError(() => parseSupervisorMessage({ ...request, uid: '' }, SCOPE)).code).toBe(
      'IPC_INVALID',
    );
    expect(ipcError(() => parseSupervisorMessage({ ...request, tenantId: T2 }, SCOPE)).code).toBe(
      'IPC_SCOPE_MISMATCH',
    );
    expect(ipcError(() => parseChildMessage({ ...result, channelAccountId: B }, SCOPE)).code).toBe(
      'IPC_SCOPE_MISMATCH',
    );
    expect(
      ipcError(() =>
        parseChildMessage({ ...result, reply: { status: 'missing', uid: 'u1' } }, SCOPE),
      ).code,
    ).toBe('IPC_INVALID');
  });
  it('correlates profile results independently and drops late replies without retaining data', async () => {
    const pending = new PendingRequests();
    const wait = pending.wait({ type: 'profile_result' }, 10_000, REQ);
    const parsed = parseChildMessage(result, SCOPE);
    if (parsed.type !== 'profile_result') throw new Error('expected profile_result');
    expect(pending.settle(parsed)).toBe('settled');
    await expect(wait.reply).resolves.toEqual(result);
    expect(pending.size).toBe(0);
    const dropped = pending.wait({ type: 'profile_result' }, 10_000, REQ);
    pending.drop(dropped.id);
    await expect(dropped.reply).rejects.toMatchObject({ code: 'IPC_DROPPED' });
    expect(ipcError(() => pending.settle(parsed)).code).toBe('IPC_UNCORRELATED');
  });
});

describe('phone lookup IPC (S11-01b)', () => {
  const PHONE = '+84912345678';
  const request = {
    type: 'lookup_request',
    ...SCOPE,
    requestId: REQ,
    phone: PHONE,
    generation: 3,
    notAfter: NOW + 10_000,
  };
  const found = { ...SCOPE, phone: PHONE, status: 'found', uid: 'u1', globalId: null };
  const result = {
    type: 'lookup_result',
    ...SCOPE,
    requestId: REQ,
    generation: 3,
    result: found,
  };

  it('validates both directions, including the nested scope', () => {
    expect(parseSupervisorMessage(request, SCOPE)).toEqual(request);
    expect(parseChildMessage(result, SCOPE)).toEqual(result);
    for (const bad of [{ phone: '123' }, { generation: 0 }, { notAfter: -1 }, { extra: 1 }]) {
      expect(
        ipcError(() => parseSupervisorMessage({ ...request, ...bad }, SCOPE), [PHONE]).code,
      ).toBe('IPC_INVALID');
    }
    const foreign = { ...result, result: { ...found, channelAccountId: B } };
    expect(ipcError(() => parseChildMessage(foreign, SCOPE), [PHONE]).code).toBe(
      'IPC_SCOPE_MISMATCH',
    );
    expect(
      ipcError(() => parseChildMessage({ ...result, result: { ...found, uid: '' } }, SCOPE)).code,
    ).toBe('IPC_INVALID');
    // SDK error text riding on a result is stripped, never forwarded.
    const noisy = { ...result, result: { ...found, status: 'not_found', message: 'SECRET' } };
    expect(JSON.stringify(parseChildMessage(noisy, SCOPE))).not.toContain('SECRET');
  });

  it.each([
    ['another generation', { generation: 4 }],
    ['another phone', { result: { ...found, phone: '+84912345679' } }],
    ['another request id', { requestId: T }],
  ])('leaves the request open for a reply with %s', async (_name, over) => {
    const pending = new PendingRequests();
    const wait = pending.wait({ type: 'lookup_result', generation: 3, phone: PHONE }, 10_000, REQ);
    const forged = parseChildMessage({ ...result, ...over }, SCOPE);
    if (forged.type !== 'lookup_result') throw new Error('expected lookup_result');
    expect(ipcError(() => pending.settle(forged), [PHONE]).code).toBe('IPC_UNCORRELATED');
    const real = parseChildMessage(result, SCOPE);
    if (real.type !== 'lookup_result') throw new Error('expected lookup_result');
    expect(pending.settle(real)).toBe('settled');
    await expect(wait.reply).resolves.toEqual(result);
    expect(ipcError(() => pending.settle(real), [PHONE]).code).toBe('IPC_UNCORRELATED');
  });
});

describe('contacts IPC (S15-15c)', () => {
  const request = { type: 'contacts_sync', ...SCOPE, requestId: REQ };
  const snapshot = {
    users: [
      {
        kind: 'user',
        externalId: 'u1',
        displayName: 'Lan',
        globalId: 'G1',
        isFriend: true,
        avatarUrl: 'https://s120-ava-talk.zadn.vn/a.jpg',
      },
      {
        kind: 'user',
        externalId: 'u2',
        displayName: null,
        globalId: null,
        isFriend: false,
        avatarUrl: null,
      },
    ],
    groups: [
      { kind: 'group', externalId: 'g1', displayName: null, memberCount: 3, avatarUrl: null },
    ],
    usersComplete: true,
    groupsComplete: false,
    dropped: 1,
  };
  const result = { type: 'contacts_result', ...SCOPE, requestId: REQ };
  const ok = { ...result, result: { ok: true, snapshot } };
  it.each([0, 2_147_483_647, null])(
    'accepts a PostgreSQL integer member count %j',
    (memberCount) => {
      const message = {
        ...result,
        result: {
          ok: true,
          snapshot: { ...snapshot, groups: [{ ...snapshot.groups[0], memberCount }] },
        },
      };
      expect(parseChildMessage(message, SCOPE)).toEqual(message);
    },
  );
  it.each([2_147_483_648, Number.MAX_SAFE_INTEGER])(
    'refuses an overflowing member count %j',
    (memberCount) => {
      const message = {
        ...result,
        result: {
          ok: true,
          snapshot: { ...snapshot, groups: [{ ...snapshot.groups[0], memberCount }] },
        },
      };
      expect(ipcError(() => parseChildMessage(message, SCOPE)).code).toBe('IPC_INVALID');
    },
  );
  it.each([
    ['user', 'displayName'],
    ['user', 'externalId'],
    ['user', 'globalId'],
    ['group', 'displayName'],
    ['group', 'externalId'],
  ] as const)('refuses NUL in a %s %s', (kind, field) => {
    const message = {
      ...result,
      result: {
        ok: true,
        snapshot:
          kind === 'user'
            ? { ...snapshot, users: [{ ...snapshot.users[0], [field]: 'Bad\u0000value' }] }
            : { ...snapshot, groups: [{ ...snapshot.groups[0], [field]: 'Bad\u0000value' }] },
      },
    };
    expect(ipcError(() => parseChildMessage(message, SCOPE)).code).toBe('IPC_INVALID');
  });
  it('requires a string-or-null avatarUrl of at most 2000 characters on users and groups', () => {
    const withUser = (user: unknown) => ({
      ...result,
      result: { ok: true, snapshot: { ...snapshot, users: [user] } },
    });
    const withGroup = (group: unknown) => ({
      ...result,
      result: { ok: true, snapshot: { ...snapshot, groups: [group] } },
    });
    const edge = `https://s120-ava-talk.zadn.vn/${'a'.repeat(1970)}`;
    expect(edge).toHaveLength(2000);
    const okUser = withUser({ ...snapshot.users[0], avatarUrl: edge });
    expect(parseChildMessage(okUser, SCOPE)).toEqual(okUser);
    const okGroup = withGroup({ ...snapshot.groups[0], avatarUrl: edge });
    expect(parseChildMessage(okGroup, SCOPE)).toEqual(okGroup);
    const without = (o: object) =>
      Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'avatarUrl'));
    const userNoAvatar = without(snapshot.users[0]!);
    const groupNoAvatar = without(snapshot.groups[0]!);
    for (const message of [
      withUser(userNoAvatar),
      withGroup(groupNoAvatar),
      withUser({ ...snapshot.users[0], avatarUrl: `${edge}a` }),
      withGroup({ ...snapshot.groups[0], avatarUrl: `${edge}a` }),
      withUser({ ...snapshot.users[0], avatarUrl: 12 }),
      withGroup({ ...snapshot.groups[0], avatarUrl: {} }),
    ])
      expect(ipcError(() => parseChildMessage(message, SCOPE)).code).toBe('IPC_INVALID');
  });
  it('validates both directions: scope, strict snapshot, failure codes', () => {
    expect(parseSupervisorMessage(request, SCOPE)).toEqual(request);
    expect(parseChildMessage(ok, SCOPE)).toEqual(ok);
    const user = { ...snapshot.users[0], phone: '+84912345678' };
    const withPhone = { ...ok, result: { ok: true, snapshot: { ...snapshot, users: [user] } } };
    expect(parseChildMessage(withPhone, SCOPE)).toEqual(withPhone);
    for (const code of ['not_connected', 'busy', 'contacts_failed']) {
      const failed = { ...result, result: { ok: false, code } };
      expect(parseChildMessage(failed, SCOPE)).toEqual(failed);
    }
    expect(ipcError(() => parseSupervisorMessage({ ...request, tenantId: T2 }, SCOPE)).code).toBe(
      'IPC_SCOPE_MISMATCH',
    );
    const invalid = [
      { ...result, result: { ok: false, code: 'timeout' } },
      { ...result, result: { ok: false, code: 'busy', detail: '+84912345678' } },
      { ...ok, result: { ok: true, snapshot: { ...snapshot, dropped: -1 } } },
      {
        ...ok,
        result: {
          ok: true,
          snapshot: { ...snapshot, users: [{ ...snapshot.users[0], phone: '84912345678' }] },
        },
      },
      {
        ...ok,
        result: {
          ok: true,
          snapshot: { ...snapshot, users: [{ ...snapshot.users[0], phoneNumber: '+84912345678' }] },
        },
      },
      {
        ...ok,
        result: {
          ok: true,
          snapshot: { ...snapshot, users: [{ ...snapshot.users[0], externalId: 'a b' }] },
        },
      },
      {
        ...ok,
        result: {
          ok: true,
          snapshot: { ...snapshot, groups: Array(5001).fill(snapshot.groups[0]) },
        },
      },
      {
        ...ok,
        result: {
          ok: true,
          snapshot: { ...snapshot, users: Array(40_001).fill(snapshot.users[0]) },
        },
      },
    ];
    for (const message of invalid)
      expect(ipcError(() => parseChildMessage(message, SCOPE), ['+84912345678']).code).toBe(
        'IPC_INVALID',
      );
  });
  it('correlates a contacts result only with a contacts request', async () => {
    const pending = new PendingRequests();
    const wait = pending.wait({ type: 'contacts_result' }, 10_000, REQ);
    const profile = parseChildMessage(
      { type: 'profile_result', ...SCOPE, requestId: REQ, reply: { status: 'missing' } },
      SCOPE,
    );
    if (profile.type !== 'profile_result') throw new Error('expected profile_result');
    expect(ipcError(() => pending.settle(profile)).code).toBe('IPC_UNCORRELATED');
    const parsed = parseChildMessage(ok, SCOPE);
    if (parsed.type !== 'contacts_result') throw new Error('expected contacts_result');
    expect(pending.settle(parsed)).toBe('settled');
    await expect(wait.reply).resolves.toEqual(ok);
  });
});

describe('group history IPC (S15-15d)', () => {
  const request = {
    type: 'group_history',
    ...SCOPE,
    requestId: REQ,
    groupId: '4000000000000000004',
  };
  const result = { type: 'group_history_result', ...SCOPE, requestId: REQ };
  const ok = { ...result, result: { ok: true, count: 200 } };
  it('validates both directions: scope, group id, count only, failure codes', () => {
    expect(parseSupervisorMessage(request, SCOPE)).toEqual(request);
    expect(parseChildMessage(ok, SCOPE)).toEqual(ok);
    for (const code of ['not_connected', 'busy', 'group_history_failed']) {
      const failed = { ...result, result: { ok: false, code } };
      expect(parseChildMessage(failed, SCOPE)).toEqual(failed);
    }
    expect(ipcError(() => parseSupervisorMessage({ ...request, tenantId: T2 }, SCOPE)).code).toBe(
      'IPC_SCOPE_MISMATCH',
    );
    for (const groupId of ['a b', '', 'x'.repeat(65), 'g\u0000'])
      expect(ipcError(() => parseSupervisorMessage({ ...request, groupId }, SCOPE)).code).toBe(
        'IPC_INVALID',
      );
    const invalid = [
      { ...result, result: { ok: false, code: 'contacts_failed' } },
      { ...result, result: { ok: true, count: -1 } },
      { ...result, result: { ok: true, count: 1.5 } },
      { ...result, result: { ok: true, count: 2, messages: ['+84912345678'] } },
      { ...result, result: { ok: false, code: 'busy', detail: '+84912345678' } },
    ];
    for (const message of invalid)
      expect(ipcError(() => parseChildMessage(message, SCOPE), ['+84912345678']).code).toBe(
        'IPC_INVALID',
      );
  });
  it('correlates a group history result only with a group history request', async () => {
    const pending = new PendingRequests();
    const wait = pending.wait({ type: 'group_history_result' }, 10_000, REQ);
    const contacts = parseChildMessage(
      { type: 'contacts_result', ...SCOPE, requestId: REQ, result: { ok: false, code: 'busy' } },
      SCOPE,
    );
    if (contacts.type !== 'contacts_result') throw new Error('expected contacts_result');
    expect(ipcError(() => pending.settle(contacts)).code).toBe('IPC_UNCORRELATED');
    const parsed = parseChildMessage(ok, SCOPE);
    if (parsed.type !== 'group_history_result') throw new Error('expected group_history_result');
    expect(pending.settle(parsed)).toBe('settled');
    await expect(wait.reply).resolves.toEqual(ok);
  });
});

describe('quota messages', () => {
  const start = (quota: unknown) => ({
    type: 'start',
    ...SCOPE,
    account: { ...SCOPE, kind: 'zalo_personal' },
    credentials: null,
    quota,
  });
  const request = { type: 'quota_request', ...SCOPE, requestId: REQ, kind: 'send', at: NOW };
  const ack = { type: 'quota_ack', ...SCOPE, requestId: REQ, kind: 'send', outcome: 'recorded' };

  it('restores a well-formed snapshot on start', () => {
    expect(parseSupervisorMessage(start(QUOTA), SCOPE)).toMatchObject({ quota: QUOTA });
    const longest = Array.from({ length: MAX_RESTORED_STARTS }, (_, i) => i);
    const full = { sends: longest, bulk: [], lookups: [] };
    expect(parseSupervisorMessage(start(full), SCOPE)).toMatchObject({ quota: full });
  });

  it.each([
    ['a missing quota', undefined],
    ['a missing list', { sends: [], bulk: [] }],
    ['an unknown list', { ...QUOTA, campaign: [] }],
    ['a negative start', { ...QUOTA, sends: [-1] }],
    ['a fractional start', { ...QUOTA, sends: [1.5] }],
    ['an unsafe integer', { ...QUOTA, sends: [2 ** 53] }],
    ['a string start', { ...QUOTA, lookups: ['1760000000000'] }],
    ['a list over MAX_RESTORED_STARTS', { ...QUOTA, bulk: Array(MAX_RESTORED_STARTS + 1).fill(1) }],
    ['a list that is not an array', { ...QUOTA, sends: {} }],
  ])('rejects a start with %s', (_, quota) => {
    expect(ipcError(() => parseSupervisorMessage(start(quota), SCOPE)).code).toBe('IPC_INVALID');
  });

  it('carries a reservation request and its acknowledgement', () => {
    for (const kind of ['send', 'bulk', 'lookup', 'profile']) {
      expect(parseChildMessage({ ...request, kind }, SCOPE)).toEqual({ ...request, kind });
    }
    for (const outcome of ['recorded', 'unavailable']) {
      expect(parseSupervisorMessage({ ...ack, outcome }, SCOPE)).toEqual({ ...ack, outcome });
    }
  });

  it.each([
    ['an unknown kind', { kind: 'broadcast' }],
    ['a negative time', { at: -1 }],
    ['a fractional time', { at: NOW + 0.5 }],
    ['no requestId', { requestId: undefined }],
    ['a non-UUID requestId', { requestId: '1' }],
  ])('rejects a quota request with %s', (_, patch) => {
    const raw = { ...request, ...patch };
    expect(ipcError(() => parseChildMessage(raw, SCOPE)).code).toBe('IPC_INVALID');
  });

  it('rejects an acknowledgement with an unknown outcome or for another account', () => {
    const maybe = { ...ack, outcome: 'maybe' };
    expect(ipcError(() => parseSupervisorMessage(maybe, SCOPE)).code).toBe('IPC_INVALID');
    const other = { ...ack, tenantId: T2 };
    expect(ipcError(() => parseSupervisorMessage(other, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    const otherRequest = { ...request, channelAccountId: B };
    const err = ipcError(() => parseChildMessage(otherRequest, SCOPE));
    expect(err.code).toBe('IPC_SCOPE_MISMATCH');
  });
});

describe('request correlation', () => {
  const result = (externalMessageId = EXT, requestId = REQ) => ({
    type: 'send_result',
    ...SCOPE,
    requestId,
    result: sent(externalMessageId),
  });
  const sendResult = (raw: unknown) => {
    const message = parseChildMessage(raw, SCOPE);
    if (message.type !== 'send_result') throw new Error('expected a send_result');
    return message;
  };
  const quotaAck = (raw: Record<string, unknown>) => {
    const ack = { type: 'quota_ack', ...SCOPE, requestId: REQ, kind: 'send', outcome: 'recorded' };
    const message = parseSupervisorMessage({ ...ack, ...raw }, SCOPE);
    if (message.type !== 'quota_ack') throw new Error('expected a quota_ack');
    return message;
  };

  it('requires a requestId on a send and its result, lowercased like a scope', () => {
    const send = { type: 'send', ...SCOPE, requestId: REQ.toUpperCase(), command: COMMAND };
    expect(parseSupervisorMessage(send, SCOPE)).toMatchObject({ requestId: REQ });
    const bare = { ...send, requestId: undefined };
    const err = ipcError(() => parseSupervisorMessage(bare, SCOPE), ['Chào chị']);
    expect(err.code).toBe('IPC_INVALID');
    expect(ipcError(() => parseChildMessage({ ...result(), requestId: 7 }, SCOPE)).code).toBe(
      'IPC_INVALID',
    );
  });

  it('rejects a result whose nested scope is not the envelope scope', () => {
    const nested = { ...result(), result: { ...sent(), channelAccountId: B } };
    expect(ipcError(() => parseChildMessage(nested, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
    const envelope = { ...result(), tenantId: T2 };
    expect(ipcError(() => parseChildMessage(envelope, SCOPE)).code).toBe('IPC_SCOPE_MISMATCH');
  });

  it('opens fresh, unique, lowercase ids and refuses an id already open', () => {
    const pending = new PendingRequests();
    const ids = new Set(
      Array.from({ length: 100 }, () => pending.open({ type: 'quota_ack', kind: 'send' })),
    );
    expect(ids.size).toBe(100);
    for (const id of ids) expect(id).toBe(id.toLowerCase());
    pending.open({ type: 'send_result', externalMessageId: EXT }, REQ);
    const again = () =>
      pending.open({ type: 'send_result', externalMessageId: EXT }, REQ.toUpperCase());
    expect(ipcError(again).code).toBe('IPC_DUPLICATE_REQUEST');
  });

  it('settles a send only with its own result, and only once', () => {
    const pending = new PendingRequests();
    pending.open({ type: 'send_result', externalMessageId: EXT }, REQ);
    const unknownId = '0199f000-0000-7000-8000-0000000000f6';
    const otherRow = '0199f000-0000-7000-8000-0000000000f7';
    for (const reply of [sendResult(result(EXT, unknownId)), sendResult(result(otherRow))]) {
      expect(ipcError(() => pending.settle(reply)).code).toBe('IPC_UNCORRELATED');
    }
    expect(ipcError(() => pending.settle(quotaAck({}))).code).toBe('IPC_UNCORRELATED');
    expect(pending.size).toBe(1); // still open: the real result may still come
    pending.settle(sendResult(result()));
    expect(pending.size).toBe(0);
    const replay = sendResult(result());
    expect(ipcError(() => pending.settle(replay)).code).toBe('IPC_UNCORRELATED');
  });

  it('settles a quota request only with an acknowledgement of its kind; dropped takes none', () => {
    const pending = new PendingRequests();
    const id = pending.open({ type: 'quota_ack', kind: 'lookup' });
    const wrongKind = quotaAck({ requestId: id, kind: 'send' });
    expect(ipcError(() => pending.settle(wrongKind)).code).toBe('IPC_UNCORRELATED');
    pending.settle(quotaAck({ requestId: id, kind: 'lookup', outcome: 'unavailable' }));
    const late = pending.open({ type: 'quota_ack', kind: 'send' });
    expect(pending.drop(late.toUpperCase())).toBe(true);
    const lateAck = quotaAck({ requestId: late });
    expect(ipcError(() => pending.settle(lateAck)).code).toBe('IPC_UNCORRELATED');
    expect(pending.drop(late)).toBe(false);
  });

  it('opens only UUID ids, as every reply carries', () => {
    const pending = new PendingRequests();
    for (const id of ['send-42', '', `${REQ} `]) {
      const err = ipcError(() => pending.open({ type: 'quota_ack', kind: 'send' }, id));
      expect(err.code).toBe('IPC_INVALID');
    }
    expect(pending.size).toBe(0);
  });

  it('takes the late result of a dropped send as `late`, once, within its TTL', () => {
    let now = NOW;
    const pending = new PendingRequests(() => now);
    pending.open({ type: 'send_result', externalMessageId: EXT }, REQ);
    expect(pending.drop(REQ)).toBe(true);
    expect(pending.size).toBe(0);
    // A result naming another row is still uncorrelated, and the id cannot be reopened.
    const otherRow = sendResult(result('0199f000-0000-7000-8000-0000000000f7'));
    expect(ipcError(() => pending.settle(otherRow)).code).toBe('IPC_UNCORRELATED');
    const reopen = () => pending.open({ type: 'send_result', externalMessageId: EXT }, REQ);
    expect(ipcError(reopen).code).toBe('IPC_DUPLICATE_REQUEST');
    now += LATE_SEND_TTL_MS - 1;
    expect(pending.settle(sendResult(result()))).toBe('late');
    const replay = sendResult(result());
    expect(ipcError(() => pending.settle(replay)).code).toBe('IPC_UNCORRELATED');
    // After the TTL a late result is unknown.
    const id = pending.open({ type: 'send_result', externalMessageId: EXT });
    pending.drop(id);
    now += LATE_SEND_TTL_MS;
    const expired = sendResult(result(EXT, id));
    expect(ipcError(() => pending.settle(expired)).code).toBe('IPC_UNCORRELATED');
  });

  it('keeps only the newest MAX_LATE_SENDS dropped sends', () => {
    const pending = new PendingRequests(() => NOW);
    const first = pending.open({ type: 'send_result', externalMessageId: EXT });
    pending.drop(first);
    for (let i = 0; i < MAX_LATE_SENDS; i++) {
      pending.drop(pending.open({ type: 'send_result', externalMessageId: EXT }));
    }
    const late = sendResult(result(EXT, first));
    expect(ipcError(() => pending.settle(late)).code).toBe('IPC_UNCORRELATED');
  });

  it('settles a reply to an open request as `settled`', () => {
    const pending = new PendingRequests();
    pending.open({ type: 'send_result', externalMessageId: EXT }, REQ);
    expect(pending.settle(sendResult(result()))).toBe('settled');
  });

  it('bounds the requests open at once', () => {
    const pending = new PendingRequests();
    for (let i = 0; i < MAX_PENDING_REQUESTS; i++)
      pending.open({ type: 'quota_ack', kind: 'send' });
    const over = () => pending.open({ type: 'quota_ack', kind: 'send' });
    expect(ipcError(over).code).toBe('IPC_TOO_MANY_PENDING');
  });
});

describe('malformed messages', () => {
  const deep: Record<string, unknown> = {};
  let node = deep;
  for (let i = 0; i < 5_000; i++) {
    const next: Record<string, unknown> = {};
    node.x = next;
    node = next;
  }

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 42],
    ['an array', [{ type: 'status' }]],
    ['a type that is not a string', { type: { toString: 1 }, ...SCOPE }],
    ['a __proto__ key', JSON.parse(`{"type":"stop","tenantId":"${T}","__proto__":{"x":1}}`)],
    ['a deeply nested value', { type: 'quota_request', ...SCOPE, requestId: REQ, kind: deep }],
    ['a huge string', { type: 'qr_cleared', ...SCOPE, reason: 'x'.repeat(1_000_000) }],
  ])('rejects %s with an IpcError, never another exception', (_, raw) => {
    ipcError(() => parseChildMessage(raw, SCOPE));
    ipcError(() => parseSupervisorMessage(raw, SCOPE));
  });
});

describe('IPC module graph', () => {
  it('never pulls filesystem storage (node:fs, the credential store) into the IPC', () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), '..');
    const seen = new Set<string>();
    const specifiers: string[] = [];
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, spec = ''] of readFileSync(file, 'utf8').matchAll(
        /^(?:import|export)\b[^;]*?from '([^']+)'/gm,
      )) {
        specifiers.push(spec);
        if (spec.startsWith('.')) walk(join(dirname(file), spec.replace(/\.js$/, '.ts')));
      }
    };
    walk(join(src, 'session/ipc.ts'));
    // contacts.ts: ipc.ts validates the contact snapshot with its bounds (S15-15c); profile.ts
    // (phone to E.164) is pure too.
    expect([...seen].map((f) => f.slice(src.length + 1)).sort()).toEqual([
      'channel/contacts.ts',
      'channel/profile.ts',
      'channel/send-limits.ts',
      'channel/sync-convert.ts',
      'channel/sync-diag.ts',
      'config.ts',
      'session/credentials-schema.ts',
      'session/ipc.ts',
    ]);
    expect(specifiers.filter((s) => s.startsWith('node:fs'))).toEqual([]);
  });
});

describe('supervisor-side quota checks', () => {
  const request = (at: number): QuotaRequest => ({
    type: 'quota_request',
    ...SCOPE,
    requestId: REQ,
    kind: 'send',
    at,
  });

  it('records a reservation at max(at, its own clock) within the skew', () => {
    for (const at of [NOW, NOW - MAX_QUOTA_SKEW_MS, NOW - 1_000]) {
      expect(reservationTime(request(at), NOW)).toBe(NOW); // a stale child clock: never in the past
    }
    for (const at of [NOW + 1, NOW + MAX_QUOTA_SKEW_MS]) {
      expect(reservationTime(request(at), NOW)).toBe(at); // ahead: the slot outlives the call start
    }
  });

  it.each([
    ['older than the skew', NOW - MAX_QUOTA_SKEW_MS - 1],
    ['a day old (would be pruned at once)', NOW - 24 * 60 * 60 * 1000],
    ['in the future beyond the skew', NOW + MAX_QUOTA_SKEW_MS + 1],
    ['zero', 0],
  ])('answers unavailable for a request time %s', (_, at) => {
    expect(reservationTime(request(at), NOW)).toBeNull();
  });

  it('validates a stored snapshot before spawning: none, well-formed, or malformed', () => {
    expect(parseQuotaSnapshot(null)).toEqual({ ok: true, snapshot: null });
    expect(parseQuotaSnapshot(undefined)).toEqual({ ok: true, snapshot: null });
    expect(parseQuotaSnapshot(QUOTA)).toEqual({ ok: true, snapshot: QUOTA });
    for (const bad of [
      { ...QUOTA, sends: [1.5] },
      { ...QUOTA, bulk: Array(MAX_RESTORED_STARTS + 1).fill(1) },
      { ...QUOTA, extra: [] },
      'not a snapshot',
    ]) {
      expect(parseQuotaSnapshot(bad)).toEqual({ ok: false, code: 'QUOTA_SNAPSHOT_MALFORMED' });
    }
  });
});

describe('waiting for replies (PendingRequests owns resolvers and deadlines, #118)', () => {
  /** Manual timers: `fire(ms)` advances and runs every timer then due. */
  function manualTimers() {
    let t = 0;
    const due = new Map<object, { at: number; fn: () => void }>();
    const timers: IpcTimers = {
      setTimeout: (fn, ms) => {
        const handle = {};
        due.set(handle, { at: t + ms, fn });
        return handle;
      },
      clearTimeout: (handle) => void due.delete(handle as object),
    };
    const fire = (ms: number) => {
      t += ms;
      for (const [handle, { at, fn }] of [...due]) {
        if (at > t) continue;
        due.delete(handle);
        fn();
      }
    };
    return { timers, fire, armed: () => due.size };
  }
  const ack = (requestId: string, kind = 'send', outcome = 'recorded') => {
    const raw = { type: 'quota_ack', ...SCOPE, requestId, kind, outcome };
    const message = parseSupervisorMessage(raw, SCOPE);
    if (message.type !== 'quota_ack') throw new Error('expected a quota_ack');
    return message;
  };

  it('resolves with the reply settle took, and clears its deadline', async () => {
    const m = manualTimers();
    const pending = new PendingRequests(() => NOW, m.timers);
    const { id, reply } = pending.wait({ type: 'quota_ack', kind: 'send' }, 10_000);
    expect(m.armed()).toBe(1);
    expect(pending.settle(ack(id, 'send', 'unavailable'))).toBe('settled');
    await expect(reply).resolves.toMatchObject({ requestId: id, outcome: 'unavailable' });
    expect(m.armed()).toBe(0);
    m.fire(10_000); // nothing left to time out
    expect(pending.size).toBe(0);
  });

  it('times out once: rejects IPC_TIMEOUT, drops the request, a late ack is uncorrelated', async () => {
    const m = manualTimers();
    const pending = new PendingRequests(() => NOW, m.timers);
    const { id, reply } = pending.wait({ type: 'quota_ack', kind: 'bulk' }, 10_000);
    m.fire(9_999);
    expect(pending.size).toBe(1);
    m.fire(1);
    await expect(reply).rejects.toMatchObject({ code: 'IPC_TIMEOUT' });
    expect(pending.size).toBe(0);
    expect(ipcError(() => pending.settle(ack(id, 'bulk'))).code).toBe('IPC_UNCORRELATED');
  });

  it('a timed-out send still takes its late result as `late`', async () => {
    const m = manualTimers();
    const pending = new PendingRequests(() => NOW, m.timers);
    const { reply } = pending.wait({ type: 'send_result', externalMessageId: EXT }, 1_000, REQ);
    m.fire(1_000);
    await expect(reply).rejects.toMatchObject({ code: 'IPC_TIMEOUT' });
    const raw = { type: 'send_result', ...SCOPE, requestId: REQ, result: sent() };
    const late = parseChildMessage(raw, SCOPE);
    if (late.type !== 'send_result') throw new Error('expected a send_result');
    expect(pending.settle(late)).toBe('late');
  });

  it('drop and dropAll reject waiters IPC_DROPPED and clear every deadline', async () => {
    const m = manualTimers();
    const pending = new PendingRequests(() => NOW, m.timers);
    const one = pending.wait({ type: 'quota_ack', kind: 'send' }, 10_000);
    const two = pending.wait({ type: 'quota_ack', kind: 'lookup' }, 10_000);
    pending.open({ type: 'quota_ack', kind: 'bulk' }); // a plain open has no waiter
    expect(pending.drop(one.id.toUpperCase())).toBe(true);
    await expect(one.reply).rejects.toMatchObject({ code: 'IPC_DROPPED' });
    expect(pending.dropAll()).toBe(2);
    await expect(two.reply).rejects.toMatchObject({ code: 'IPC_DROPPED' });
    expect(pending.size).toBe(0);
    expect(m.armed()).toBe(0);
  });

  it('an ignored rejected wait never raises unhandledRejection; open errors throw', async () => {
    const unhandled: unknown[] = [];
    const on = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', on);
    try {
      const pending = new PendingRequests(() => NOW, manualTimers().timers);
      const { id } = pending.wait({ type: 'quota_ack', kind: 'send' }, 1, REQ);
      pending.drop(id);
      const again = () => pending.wait({ type: 'quota_ack', kind: 'send' }, 1, 'nope');
      expect(ipcError(again).code).toBe('IPC_INVALID');
      await new Promise((r) => setImmediate(r));
    } finally {
      process.off('unhandledRejection', on);
    }
    expect(unhandled).toEqual([]);
  });
});

describe('answered requests', () => {
  it('returns the same answer for a re-delivered id (any case) within the TTL', () => {
    let now = NOW;
    const answered = new AnsweredRequests<string>(() => now);
    answered.set(REQ, 'sent:9001');
    expect(answered.get(REQ.toUpperCase())).toBe('sent:9001');
    now += ANSWERED_TTL_MS - 1;
    expect(answered.get(REQ)).toBe('sent:9001');
    now += 1;
    expect(answered.get(REQ)).toBeUndefined();
    expect(answered.size).toBe(0);
  });

  it('keeps only the newest MAX_ANSWERED_REQUESTS', () => {
    const answered = new AnsweredRequests<number>(() => NOW);
    const id = (i: number) => `0199f000-0000-7000-8000-${String(i).padStart(12, '0')}`;
    for (let i = 0; i <= MAX_ANSWERED_REQUESTS; i++) answered.set(id(i), i);
    expect(answered.size).toBe(MAX_ANSWERED_REQUESTS);
    expect(answered.get(id(0))).toBeUndefined();
    expect(answered.get(id(MAX_ANSWERED_REQUESTS))).toBe(MAX_ANSWERED_REQUESTS);
  });
});

describe('account identity IPC', () => {
  it('requires selfUid and a bounded displayName on credentials', () => {
    const message = { type: 'credentials', ...SCOPE, credentials: CREDS, displayName: null };
    expect(() => parseChildMessage(message, SCOPE)).toThrow(IpcError);
    expect(() =>
      parseChildMessage({ ...message, selfUid: 'own', displayName: 'n'.repeat(201) }, SCOPE),
    ).toThrow(IpcError);
    expect(parseChildMessage({ ...message, selfUid: 'own' }, SCOPE)).toMatchObject({
      selfUid: 'own',
      displayName: null,
    });
  });

  it('accepts only account_mismatch and the child scope on credentials_refused', () => {
    const message = { type: 'credentials_refused', ...SCOPE, reason: 'account_mismatch' };
    expect(parseSupervisorMessage(message, SCOPE)).toEqual(message);
    expect(() => parseSupervisorMessage({ ...message, reason: 'other' }, SCOPE)).toThrow(IpcError);
    expect(() => parseSupervisorMessage({ ...message, channelAccountId: B }, SCOPE)).toThrow(
      'IPC_SCOPE_MISMATCH',
    );
  });
});

it('accepts only a strict, account-scoped credentials_saved acknowledgement', () => {
  const saved = { type: 'credentials_saved', ...SCOPE };
  expect(parseSupervisorMessage(saved, SCOPE)).toEqual(saved);
  expect(() => parseSupervisorMessage({ ...saved, channelAccountId: B }, SCOPE)).toThrow(
    'IPC_SCOPE_MISMATCH',
  );
  expect(() => parseSupervisorMessage({ ...saved, selfUid: 'unexpected' }, SCOPE)).toThrow(
    IpcError,
  );
});

describe('verify_send (S11-04b)', () => {
  const verify = {
    type: 'verify_send',
    ...SCOPE,
    requestId: REQ,
    uid: '555000111',
    code: '654321',
  };

  it('parses a valid portal code message, scope lowercased', () => {
    expect(parseSupervisorMessage(verify, SCOPE)).toEqual(verify);
    const upper = { ...verify, tenantId: T.toUpperCase(), channelAccountId: A.toUpperCase() };
    expect(parseSupervisorMessage(upper, SCOPE)).toMatchObject(SCOPE);
  });

  it.each([
    { name: 'a 5-digit code', over: { code: '12345' } },
    { name: 'a 7-digit code', over: { code: '1234567' } },
    { name: 'a code with a letter', over: { code: '12345a' } },
    { name: 'a numeric code', over: { code: 123456 } },
    { name: 'an empty uid', over: { uid: '' } },
    { name: 'a request id that is not a uuid', over: { requestId: 'not-a-uuid' } },
    { name: 'an extra key', over: { text: 'Mã xác minh 654321' } },
  ])('refuses $name as IPC_INVALID, never quoting the code', ({ over }) => {
    const err = ipcError(
      () => parseSupervisorMessage({ ...verify, ...over }, SCOPE),
      ['654321', '555000111'],
    );
    expect(err.code).toBe('IPC_INVALID');
    expect(err.message).not.toMatch(/\d{5,}/);
  });

  it('refuses another account or tenant as IPC_SCOPE_MISMATCH, never quoting the code', () => {
    for (const foreign of [{ channelAccountId: B }, { tenantId: T2 }]) {
      const err = ipcError(
        () => parseSupervisorMessage({ ...verify, ...foreign }, SCOPE),
        ['654321', '555000111'],
      );
      expect(err.code).toBe('IPC_SCOPE_MISMATCH');
    }
  });
});
