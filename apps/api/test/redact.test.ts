// Unit tests of the log redaction rules (CLAUDE.md invariant 7): sensitive keys, phone masking,
// ids and amounts left intact, error allowlist, the arguments of a log call, and a linear-time scan.
// Pure functions: no server, no external calls.
import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  redact,
  redactArgs,
  scrub,
  serializeError,
} from '../src/platform/logger/redact.js';

const SECRET = 'sentinel-Secret-9f3b';
/** A Proxy whose prototype cannot be read, so `instanceof` throws (as for a revoked Proxy). */
const unreadable = () =>
  new Proxy(
    {},
    {
      getPrototypeOf: () => {
        throw new Error('trap');
      },
    },
  );
const PHONE = '0901234567';

describe('redact: sensitive keys', () => {
  it.each([
    'password',
    'DB_PASSWORD',
    'passwd',
    'pass',
    'clientSecret',
    'accessToken',
    'refresh_token',
    'jwt',
    'bearer',
    'signature',
    'auth',
    'authorization',
    'Cookie',
    'set-cookie',
    'cookies',
    'api_key',
    'privateKey',
    'vapidPrivateKey',
    'encryptionKey',
    'dataKey',
    'key',
    'credentials',
    'session',
    'sessionId',
    'session_data',
    'sessionToken',
    'imei',
    'imeiHash',
    'zpw_enk',
    'zpw_sek',
    'zpsid',
    'zps_token',
    'ZPSID',
    'phone',
    'phoneNumber',
    'customerPhone',
    'sdt',
    'msisdn',
    'mobile',
    'tel',
    'email',
    'otp',
    'pin',
    'content',
    'text',
    'body',
    'message',
    'messages',
    'note',
    'notes',
    'photo',
    'beforePhoto',
    'afterPhotos',
    'images',
    'skinCondition',
    'allergy',
    'allergies',
    'contraindications',
    'doctorNote',
    'healthNotes',
    // Compound keys (word parts and substrings).
    'lastMessage',
    'messageText',
    'customerNote',
    'treatmentNote',
    'medicalHistory',
    'otpCode',
    'pinCode',
    'passcode',
    'authCode',
    'authHeader',
    'proxy-authorization',
    'sid',
    'privateKeyPem',
    'x-api-key',
    'PIN_CODE',
    'x'.repeat(95) + '_password',
    'y'.repeat(101), // fail closed: a key over 100 characters is never trusted
  ])('redacts %s at any depth', (key) => {
    expect(redact({ a: [{ [key]: { v: SECRET } }] })).toEqual({ a: [{ [key]: REDACTED }] });
  });

  it.each([
    'msg',
    'requestId',
    'statusCode',
    'route',
    'name',
    'healthy',
    'level',
    'time',
    'pid',
    'hostname',
    'context',
    'responseTime',
    'durationMs',
    'pinned',
    'messageId',
    'externalMessageId',
    'contentType',
    'status_code',
    'tenantId',
    'conversationId',
    'zaloMsgId',
  ])('keeps %s (values still phone-masked)', (key) => {
    expect(redact({ [key]: 'v' })).toEqual({ [key]: 'v' });
    expect(redact({ [key]: PHONE })).toEqual({ [key]: 'xxx567' });
  });

  it('masks phone numbers used as keys', () => {
    expect(redact({ retries: { [PHONE]: 3, '+84 912 345 678': 1 } })).toEqual({
      retries: { xxx567: 3, xxx678: 1 },
    });
  });

  it('keeps booleans under sensitive keys (phoneVerified) but not strings or numbers', () => {
    expect(redact({ phoneVerified: true, phone: PHONE, tel: 84901234567 })).toEqual({
      phoneVerified: true,
      phone: REDACTED,
      tel: REDACTED,
    });
  });

  it('keeps numbers as numbers: amounts, 2^53+ ids, floats (phones in numbers only by key)', () => {
    const big = 2 ** 60;
    expect(redact({ amount: 84500000000, big, f: 0.0123456789, n: 84901234567 })).toEqual({
      amount: 84500000000,
      big,
      f: 0.0123456789,
      n: 84901234567,
    });
  });

  it.each([
    [{ key: 'zpsid', value: SECRET, domain: '.zalo.me' }],
    [{ key: 'zpw_sek', value: SECRET }],
    [{ name: 'session', value: SECRET }],
    [{ key: '_zlang', value: SECRET, path: '/', domain: 'chat.zalo.me' }], // any cookie (domain)
  ])('redacts the value of a cookie entry %j', (entry) => {
    expect(JSON.stringify(redact({ cookies: { jar: [entry] }, jar: [entry] }))).not.toContain(
      SECRET,
    );
    expect(redact(entry)).toMatchObject({ value: REDACTED });
  });

  it('keeps the value of an ordinary { key, value } pair', () => {
    expect(redact({ key: 'locale', value: 'vi' })).toEqual({ key: REDACTED, value: 'vi' });
    expect(redact({ name: 'branch', value: 'Q1' })).toEqual({ name: 'branch', value: 'Q1' });
  });

  it('keeps the verdicts right under key churn (phone and id keys are never cached)', () => {
    for (let i = 0; i < 3_000; i += 1)
      redact({ [`09${String(i).padStart(8, '0')}`]: 1, [`k${i}`]: 1 });
    expect(redact({ password: SECRET, level: 'info', note: 'x' })).toEqual({
      password: REDACTED,
      level: 'info',
      note: REDACTED,
    });
  });

  it('key-redacts message under err/error/cause when the value is not a real Error', () => {
    const chat = `chao chi, em goi lai sau`;
    expect(redact({ error: { message: chat }, errors: [{ message: chat }], cause: chat })).toEqual({
      error: { message: REDACTED },
      errors: [{ message: REDACTED }],
      cause: chat,
    });
    // An error-shaped plain object (API payload, zca-js response) is not trusted, frames or not.
    const shaped = { type: 'Error', message: chat, stack: `Error: x\n    at f (a.ts:1:1)` };
    expect(redact({ err: shaped, error: shaped })).toEqual({
      err: { type: 'Object', message: REDACTED, stack: shaped.stack },
      error: { type: 'Error', message: REDACTED, stack: shaped.stack },
    });
  });

  it('serializes an Error at any key (pg detail, axios config dropped), Maps and Sets', () => {
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      detail: 'Key (email)=(lan@spa.vn) already exists',
    });
    const axiosErr = Object.assign(new Error(`send to ${PHONE} failed`), {
      config: { headers: { Authorization: `Bearer ${SECRET}` }, data: '{"note":"di ung"}' },
    });
    const out = redact({
      job: { pgErr, list: [axiosErr] },
      map: new Map([
        ['token', SECRET],
        [PHONE, 'x'],
      ]),
      set: new Set([PHONE]),
    });
    expect(out).toMatchObject({
      job: {
        pgErr: { type: 'Error', code: '23505', message: expect.any(String) },
        list: [{ type: 'Error', message: 'send to xxx567 failed' }],
      },
      map: { token: REDACTED, xxx567: 'x' },
      set: ['xxx567'],
    });
    expect(JSON.stringify(out)).not.toMatch(/lan@spa|di ung|Bearer|detail|config/);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it('never throws from a hostile getter, toJSON or Proxy', () => {
    const getter = Object.defineProperty({}, 'x', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
    const toJSON = {
      toJSON: () => {
        throw new Error('toJSON');
      },
    };
    const proxy = unreadable();
    expect(redact({ a: getter, b: toJSON, c: 1, d: proxy, err: proxy })).toEqual({
      a: '[Unserializable]',
      b: '[Unserializable]',
      c: 1,
      d: '[Unserializable]',
      err: { type: 'Unserializable' },
    });
  });

  it('keeps accepted request ids, masks phone-shaped ones at any depth', () => {
    const ulid = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const uuid = '0190f3e2-7a1b-7c3d-8e4f-123456789abc';
    expect(redact({ requestId: ulid, meta: { requestId: uuid } })).toEqual({
      requestId: ulid,
      meta: { requestId: uuid },
    });
    expect(redact({ requestId: PHONE, meta: { requestId: PHONE } })).toEqual({
      requestId: 'xxx567',
      meta: { requestId: 'xxx567' },
    });
  });

  it('truncates cycles and deep values', () => {
    const cyclic: Record<string, unknown> = { n: 1 };
    cyclic.self = cyclic;
    expect(JSON.stringify(redact({ cyclic }))).toContain('[Truncated]');
  });
});

describe('serializeError', () => {
  it('decides "real Error" by instanceof when logged: a frameless Error keeps its message', () => {
    const error = new Error(`no Zalo user ${PHONE}`);
    error.stack = undefined; // Error.stackTraceLimit = 0, a replaced or remote stack
    expect(serializeError(error)).toMatchObject({ type: 'Error', message: 'no Zalo user xxx567' });
    expect(serializeError({ message: 'x', stack: 'Error: x\n    at f' })).toMatchObject({
      type: 'Object',
      message: REDACTED,
    });
  });

  it('cuts Drizzle params out of message and stack, keeping the frames', () => {
    const error = new Error(`Failed query: select $1, $2\nparams: lan@spa.vn,${PHONE}`);
    const out = serializeError(error);
    expect(out.message).toBe('Failed query: select $1, $2');
    expect(out.stack).toMatch(/^Error: Failed query: select \$1, \$2\n\s+at /);
    expect(JSON.stringify(out)).not.toMatch(/lan@spa|params|xxx567|0901234567/);
  });

  it('documents the accepted exception: secrets inside an error message are not redacted', () => {
    // Owner decision (redact.ts header): message/stack of a real Error are phone-masked only.
    const error = new Error(`connect failed token=${SECRET} for ${PHONE}`);
    const out = redact({ err: error }) as { err: { message: string } };
    expect(out.err.message).toBe(`connect failed token=${SECRET} for xxx567`);
  });

  it('never throws, and returns its own result unchanged (serializers.err after redact)', () => {
    const proxy = unreadable();
    expect(serializeError(proxy)).toEqual({ type: 'Unserializable' });
    const once = serializeError(new Error('x'));
    expect(serializeError(once)).toBe(once);
    expect(redact({ logged: once })).toEqual({ logged: once }); // its message is not re-redacted
    expect(serializeError(`thrown ${PHONE}`)).toEqual({ type: 'string', message: 'thrown xxx567' });
  });
});

describe('redactArgs: one log call', () => {
  const ERR = new Error(`boom ${PHONE}`);

  it.each([
    ['%s with an Error', ['send failed: %s', ERR], 'send failed: Error: boom xxx567'],
    ['%o with an Error', ['send failed: %o', ERR], "send failed: 'Error: boom xxx567'"],
    [
      '%j with an object',
      ['send %j', { phone: PHONE, to: PHONE }],
      `send {"phone":"${REDACTED}","to":"xxx567"}`,
    ],
    ['%d', ['%d retries', 3], '3 retries'],
    [
      'extra args',
      ['sent to', PHONE, { cookie: SECRET }],
      `sent to xxx567 { cookie: '${REDACTED}' }`,
    ],
    ['a list of phones', [`to 0901234567,0912345678;0987654321`], 'to xxx567,xxx678;xxx321'],
    ['a non-string first argument', [84901234567], 'xxx567'],
    ['%% and a literal %s without args', ['100%% %s'], '100%% %s'],
  ])('formats %s', (_name, args, msg) => {
    expect(redactArgs(args)).toEqual([{}, msg]);
  });

  it('turns an Error-only call into err + its masked message (pino would copy the raw one)', () => {
    const [fields, msg] = redactArgs([ERR]);
    expect(msg).toBe('boom xxx567');
    expect(fields.err).toMatchObject({ type: 'Error', message: 'boom xxx567' });
    expect(redactArgs([{ err: ERR }])[1]).toBe('boom xxx567');
    expect(redactArgs([{ err: ERR }, undefined])[1]).toBe('boom xxx567');
    expect(redactArgs([{ err: { message: 'sdk text' } }])[1]).toBe(REDACTED);
  });

  it('redacts the merging object and keeps an explicit msg', () => {
    expect(redactArgs([{ phone: PHONE, n: 1 }, 'saved %s', PHONE])).toEqual([
      { phone: REDACTED, n: 1 },
      'saved xxx567',
    ]);
    expect(redactArgs([undefined, 'x'])).toEqual([{}, 'x']);
    expect(redactArgs([])).toEqual([{}]);
  });

  it('never throws on a hostile merging object or argument', () => {
    const proxy = unreadable();
    expect(redactArgs([proxy])).toEqual([{ data: '[Unserializable]' }]);
    expect(redactArgs([{}, 'x %j', proxy])).toEqual([{}, 'x "[Unserializable]"']);
  });
});

describe('scrub: phone numbers in free text', () => {
  it.each([
    ['0901234567', 'xxx567'],
    ['+84 901 234 567', 'xxx567'],
    ['090.123.4567', 'xxx567'],
    ['84901234567', 'xxx567'],
    ['ban 02838123456.', 'ban xxx456.'],
    ['ord_0901234567', 'ord_xxx567'],
    ['sdt0901234567', 'sdtxxx567'],
    ['"\\n0901234567"', '"\\nxxx567"'],
    ['0901234567Lan', 'xxx567Lan'],
    ['zalo-0901234567', 'zalo-xxx567'],
    ['090-123-4567', 'xxx567'],
    ['0901 234 567', 'xxx567'],
    ['028 3812 3456', 'xxx456'],
    ['+84 28 3812 3456', 'xxx456'],
    // 4-2-2-2 grouping and lists: every number is masked.
    ['0901 23 45 67', 'xxx567'],
    ['0901.23.45.67', 'xxx567'],
    ['0901-23-45-67', 'xxx567'],
    ['0901234567,0912345678', 'xxx567,xxx678'],
    ['0901234567, 0912345678; 0987654321', 'xxx567, xxx678; xxx321'],
    ['0901234567;0912345678', 'xxx567;xxx678'],
    ['0901234567:0912345678', 'xxx567:xxx678'],
    ['Khách 0901234567 đặt lịch', 'Khách xxx567 đặt lịch'],
    ['gọi 0901 23 45 67 đã nghe', 'gọi xxx567 đã nghe'],
    // Left intact: ids, dates, floats, amounts.
    ['f0123456-7890-7abc-8def-0123456789ab', 'f0123456-7890-7abc-8def-0123456789ab'],
    ['84123456-7890-7abc-8def-0123456789ab', '84123456-7890-7abc-8def-0123456789ab'],
    ['09-10-2026 12:34', '09-10-2026 12:34'],
    ['09.10.2026 08:30', '09.10.2026 08:30'],
    ['0190f3e2-7a1b-7c3d-8e4f-01234567890a', '0190f3e2-7a1b-7c3d-8e4f-01234567890a'],
    ['0.0123456789', '0.0123456789'],
    ['1,0901234567', '1,xxx567'],
    ['hex 0123456789abcdef', 'hex 0123456789abcdef'],
    ['hash deadbeef0123456789', 'hash deadbeef0123456789'],
    ['token bk7Qz2xLm9Pw4Rt8Yv3Nc6Hd', 'token bk7Qz2xLm9Pw4Rt8Yv3Nc6Hd'],
    ['ULID 01ARZ3NDEKTSV4RRFFQ69G5FAV', 'ULID 01ARZ3NDEKTSV4RRFFQ69G5FAV'],
    ['msgId 7461234567890', 'msgId 7461234567890'],
    ['zalo uid 8412345678901234567', 'zalo uid 8412345678901234567'],
    ['at 1760000000000 ms', 'at 1760000000000 ms'],
    ['id 01928374-5612-7abc-8def-0123456789ab', 'id 01928374-5612-7abc-8def-0123456789ab'],
    ['id 0190F3E2-7A1B-7C3D-8E4F-123456789ABC', 'id 0190F3E2-7A1B-7C3D-8E4F-123456789ABC'],
    ['at f (/repo/a.ts:123:45)', 'at f (/repo/a.ts:123:45)'],
    ['2026-10-19T06:12:20.215Z', '2026-10-19T06:12:20.215Z'],
    ['84.500.000.000đ', '84.500.000.000đ'],
    ['84.500.000.000 đ', '84.500.000.000 đ'],
    ['84.500.000.000 ₫', '84.500.000.000 ₫'],
    ['84.500.000.000 VND', '84.500.000.000 VND'],
    ['84.500.000.000 đồng', '84.500.000.000 đồng'],
    ['1.084.500.000đ', '1.084.500.000đ'],
    ['84.500.000.000.000đ', '84.500.000.000.000đ'],
    ['08.450.000.000 đ', '08.450.000.000 đ'],
  ])('%s → %s', (text, expected) => {
    expect(scrub(text)).toBe(expected);
  });

  const timed = (fn: () => unknown) => {
    const started = performance.now();
    fn();
    return performance.now() - started;
  };

  it.each([
    ['digits', '0'.repeat(1 << 20)],
    ['grouped digits', '09 '.repeat(350_000)],
    ['4-digit groups', '0901 '.repeat(210_000)],
    ['words', 'a-'.repeat(1 << 19)],
    ['phone numbers', `${PHONE} `.repeat(95_000)],
    ['a phone list', `${PHONE},`.repeat(95_000)],
    ['amounts', '84.500.000.000đ '.repeat(65_000)],
  ])('scrubs 1 MB of %s in well under 100 ms (linear scan)', (_name, text) => {
    expect(timed(() => scrub(text))).toBeLessThan(100);
    // The whole path of one log call: the merging object walked, or the message formatted.
    expect(timed(() => redactArgs([{ nested: [text] }]))).toBeLessThan(100);
    expect(timed(() => redactArgs(['%s', text]))).toBeLessThan(100);
  });
});
