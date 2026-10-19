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
  ])('redacts %s at any depth', (key) => {
    expect(redact({ a: [{ [key]: { v: SECRET } }] })).toEqual({ a: [{ [key]: REDACTED }] });
  });

  it.each(['msg', 'context', 'requestId', 'statusCode', 'route', 'name', 'healthy', 'pinned'])(
    'keeps %s',
    (key) => {
      expect(redact({ [key]: 'v' })).toEqual({ [key]: 'v' });
    },
  );

  it('keeps booleans under sensitive keys (phoneVerified) but not strings or numbers', () => {
    expect(redact({ phoneVerified: true, phone: PHONE, tel: 84 })).toEqual({
      phoneVerified: true,
      phone: REDACTED,
      tel: REDACTED,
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

  it('never changes requestId, masks phone numbers given as numbers, truncates cycles', () => {
    const cyclic: Record<string, unknown> = { n: 84901234567 };
    cyclic.self = cyclic;
    const out = redact({ requestId: PHONE, cyclic }) as Record<string, unknown>;
    expect(out.requestId).toBe(PHONE);
    expect(out.cyclic).toMatchObject({ n: 'xxx567', self: { n: 'xxx567' } });
    expect(JSON.stringify(out)).toContain('[Truncated]');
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
