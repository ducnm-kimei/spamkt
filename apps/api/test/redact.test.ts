// Unit tests of the log redaction rules (CLAUDE.md invariant 7): sensitive keys, phone masking,
// ids left intact, and a linear-time scan. Pure functions: no server, no external calls.
import { describe, expect, it } from 'vitest';
import { REDACTED, redact, redactLine, scrub } from '../src/platform/logger/redact.js';

const SECRET = 'sentinel-Secret-9f3b';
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
    expect(redact({ phoneVerified: true, phone: PHONE, tel: 84 })).toEqual({
      phoneVerified: true,
      phone: REDACTED,
      tel: REDACTED,
    });
  });

  it('key-redacts message under err/error/cause when it is not a serialized Error', () => {
    const chat = `chao chi, em goi lai sau`;
    expect(redact({ error: { message: chat }, errors: [{ message: chat }], cause: chat })).toEqual({
      error: { message: REDACTED },
      errors: [{ message: REDACTED }],
      cause: chat,
    });
    expect(redact({ err: { type: 'Error', message: chat, stack: 'no frames' } })).toEqual({
      err: { type: 'Error', message: REDACTED, stack: 'no frames' },
    });
  });

  it('serializes Errors, Maps and Sets instead of turning them into {}', () => {
    const error = new Error(`send to ${PHONE} failed`, { cause: { password: SECRET } });
    const out = redact({
      error,
      map: new Map([
        ['token', SECRET],
        [PHONE, 'x'],
      ]),
      set: new Set([PHONE]),
    });
    expect(out).toMatchObject({
      error: { type: 'Error', message: 'send to xxx567 failed', cause: { type: 'Object' } },
      map: { token: REDACTED, xxx567: 'x' },
      set: ['xxx567'],
    });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it('never throws from a hostile getter or toJSON', () => {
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
    expect(redact({ a: getter, b: toJSON, c: 1 })).toEqual({
      a: '[Unserializable]',
      b: '[Unserializable]',
      c: 1,
    });
  });

  it('keeps message and stack of serialized errors, scrubbed', () => {
    const err = { type: 'Error', message: `no ${PHONE}`, stack: `Error: no ${PHONE}\n    at f` };
    expect(redact({ err: { ...err, cause: err } })).toEqual({
      err: {
        type: 'Error',
        message: 'no xxx567',
        stack: 'Error: no xxx567\n    at f',
        cause: { type: 'Error', message: 'no xxx567', stack: 'Error: no xxx567\n    at f' },
      },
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

  it('masks phone numbers given as numbers, keeps other numbers, truncates cycles', () => {
    const cyclic: Record<string, unknown> = { n: 84901234567, f: 0.0123456789 };
    cyclic.self = cyclic;
    const out = redact({ cyclic }) as Record<string, unknown>;
    expect(out.cyclic).toMatchObject({ n: 'xxx567', f: 0.0123456789, self: { n: 'xxx567' } });
    expect(JSON.stringify(out)).toContain('[Truncated]');
  });

  it('documents the accepted exception: secrets inside an error message are not redacted', () => {
    // Owner decision (redact.ts header): message/stack of a real Error are phone-masked only.
    const error = new Error(`connect failed token=${SECRET} for ${PHONE}`);
    const out = redact({ err: error }) as { err: { message: string } };
    expect(out.err.message).toBe(`connect failed token=${SECRET} for xxx567`);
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
    ['f0123456-7890-7abc-8def-0123456789ab', 'f0123456-7890-7abc-8def-0123456789ab'],
    ['84123456-7890-7abc-8def-0123456789ab', '84123456-7890-7abc-8def-0123456789ab'],
    ['09-10-2026 12:34', '09-10-2026 12:34'],
    ['0190f3e2-7a1b-7c3d-8e4f-01234567890a', '0190f3e2-7a1b-7c3d-8e4f-01234567890a'],
    ['0.0123456789', '0.0123456789'],
    ['hex 0123456789abcdef', 'hex 0123456789abcdef'],
    ['hash deadbeef0123456789', 'hash deadbeef0123456789'],
    ['token bk7Qz2xLm9Pw4Rt8Yv3Nc6Hd', 'token bk7Qz2xLm9Pw4Rt8Yv3Nc6Hd'],
    ['ULID 01ARZ3NDEKTSV4RRFFQ69G5FAV', 'ULID 01ARZ3NDEKTSV4RRFFQ69G5FAV'],
    ['msgId 7461234567890', 'msgId 7461234567890'],
    ['at 1760000000000 ms', 'at 1760000000000 ms'],
    ['id 01928374-5612-7abc-8def-0123456789ab', 'id 01928374-5612-7abc-8def-0123456789ab'],
    ['id 0190F3E2-7A1B-7C3D-8E4F-123456789ABC', 'id 0190F3E2-7A1B-7C3D-8E4F-123456789ABC'],
    ['at f (/repo/a.ts:123:45)', 'at f (/repo/a.ts:123:45)'],
    ['2026-10-19T06:12:20.215Z', '2026-10-19T06:12:20.215Z'],
  ])('%s → %s', (text, expected) => {
    expect(scrub(text)).toBe(expected);
  });

  it.each([
    ['digits', '0'.repeat(1 << 20)],
    ['grouped digits', '09 '.repeat(350_000)],
    ['words', 'a-'.repeat(1 << 19)],
    ['phone numbers', `${PHONE} `.repeat(95_000)],
  ])('scrubs 1 MB of %s in well under 100 ms (linear scan)', (_name, text) => {
    const timed = (fn: () => unknown) => {
      const started = performance.now();
      fn();
      return performance.now() - started;
    };
    expect(timed(() => scrub(text))).toBeLessThan(100);
    // The whole path of one log line: parse, walk, scrub, serialize.
    expect(timed(() => redactLine(JSON.stringify({ msg: text })))).toBeLessThan(100);
  });
});

describe('redactLine', () => {
  it('redacts a serialized pino line and keeps it one JSON line', () => {
    const line = `${JSON.stringify({ level: 'info', msg: `goi ${PHONE}`, cookie: SECRET })}\n`;
    const out = redactLine(line);
    expect(out.endsWith('\n')).toBe(true);
    expect(JSON.parse(out)).toEqual({ level: 'info', msg: 'goi xxx567', cookie: REDACTED });
  });

  it('masks phones in a line that is not JSON', () => {
    expect(redactLine(`plain ${PHONE}\n`)).toBe('plain xxx567\n');
  });
});
