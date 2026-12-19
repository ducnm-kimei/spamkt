// The gateway's own allowlist: its messages and fields only, service `zalo-gateway`. Every sentinel
// a Zalo session can carry (cookie, imei, credentials, phone, message text, raw payload, SDK error
// text) is injected and must never reach the output.
import { createLogger, LOG } from '@spamkt/logger';
import { describe, expect, it } from 'vitest';
import { createGatewayLogger, GATEWAY_LOG } from './logger.js';

const T = '0199f000-0000-7000-8000-000000000001';
const A = '0199f000-0000-7000-8000-0000000000a1';
const R = '0199f000-0000-7000-8000-0000000000c3';
const PHONE = '84901234567';
const SENTINELS = ['zpw_sek', 'COOKIE-SENTINEL', 'IMEI-SENTINEL', PHONE, '0901234567', 'Chào chị'];

const LINE_KEYS = new Set([
  ...['level', 'time', 'msg', 'service', 'droppedFields', 'requestId', 'tenantId'],
  ...['channelAccountId', 'state', 'code', 'closeCode', 'attempt', 'durationMs', 'count'],
  ...['variables', 'err'],
  ...['users', 'groups', 'dropped', 'gone', 'usersComplete', 'groupsComplete'],
  ...['avatars', 'avatarsFailed'],
]);

const capture = () => {
  const lines: string[] = [];
  return { lines, write: (line: string) => void lines.push(line) };
};

function logged(write: (log: ReturnType<typeof createGatewayLogger>) => void) {
  const out = capture();
  write(createGatewayLogger('trace', out));
  const text = out.lines.join('');
  for (const s of SENTINELS) expect(text).not.toContain(s);
  return out.lines.map((line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed).filter((k) => !LINE_KEYS.has(k))).toEqual([]);
    expect([...Object.values(GATEWAY_LOG), LOG.unlisted]).toContain(parsed.msg);
    expect(parsed.service).toBe('zalo-gateway');
    return parsed;
  });
}

/** zca-js style API error: a message holding request data and a numeric code. */
class ZaloApiError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

describe('gateway logger', () => {
  it('logs contact counts, boolean completeness and stable failure codes without private fields', () => {
    const lines = logged((log) => {
      log.info(GATEWAY_LOG.contactsSynced, {
        tenantId: T,
        channelAccountId: A,
        users: 2,
        groups: 1,
        dropped: 0,
        gone: 3,
        avatars: 5,
        avatarsFailed: 1,
        usersComplete: true,
        groupsComplete: false,
        avatarUrl: 'https://s120-ava-talk.zadn.vn/avatar-sentinel.jpg',
        displayName: 'Chào chị',
        externalId: PHONE,
        globalId: 'COOKIE-SENTINEL',
      } as never);
      log.warn(GATEWAY_LOG.contactsSyncFailed, { code: 'not_connected' });
    });
    expect(lines[0]).toMatchObject({
      users: 2,
      groups: 1,
      dropped: 0,
      gone: 3,
      avatars: 5,
      avatarsFailed: 1,
      usersComplete: true,
      groupsComplete: false,
      droppedFields: 4, // displayName, externalId, globalId and the avatar URL never reach a line
    });
    expect(JSON.stringify(lines[0])).not.toContain('avatar-sentinel');
    expect(lines[1]).toMatchObject({ code: 'not_connected' });
    expect(lines[1]).not.toHaveProperty('droppedFields');
  });

  it('logs stream trimming with only scope, status code and trimmed count', () => {
    const lines = logged((log) => {
      const child = log.child({ tenantId: T, channelAccountId: A });
      child.info(GATEWAY_LOG.streamTrim, { code: 'OK', count: 7 });
      child.warn(GATEWAY_LOG.streamTrim, { code: 'MISSING_GROUP', count: 1 });
      child.warn(GATEWAY_LOG.streamTrim, { code: 'PINNED', count: 60 });
    });
    expect(lines.map((line) => [line.msg, line.code, line.count])).toEqual([
      ['stream.trim', 'OK', 7],
      ['stream.trim', 'MISSING_GROUP', 1],
      ['stream.trim', 'PINNED', 60],
    ]);
    expect(lines.map((line) => line.level)).toEqual(['info', 'warn', 'warn']);
    for (const line of lines) {
      expect(line).toMatchObject({ tenantId: T, channelAccountId: A });
      expect(line).not.toHaveProperty('droppedFields');
    }
  });

  it('logs its own messages with validated scope, state and codes', () => {
    const [line] = logged((log) =>
      log.child({ tenantId: T, channelAccountId: A }).warn(GATEWAY_LOG.sessionState, {
        state: 'disconnected',
        code: 'LISTENER_CLOSED',
        closeCode: 1006,
        attempt: 3,
        requestId: R,
      }),
    );
    expect(line).toMatchObject({
      level: 'warn',
      msg: 'session.state',
      tenantId: T,
      channelAccountId: A,
      state: 'disconnected',
      code: 'LISTENER_CLOSED',
      closeCode: 1006,
      attempt: 3,
      requestId: R,
    });
    expect(line).not.toHaveProperty('droppedFields');
  });

  it('drops credentials, payloads, message text and phones, counting them', () => {
    const lines = logged((log) => {
      // Deliberately outside the declared types, as a careless caller would pass them.
      const fields: Record<string, unknown> = {
        tenantId: T,
        cookie: [{ key: 'zpw_sek', value: 'COOKIE-SENTINEL' }],
        imei: 'IMEI-SENTINEL',
        credentials: { imei: 'IMEI-SENTINEL' },
        text: 'Chào chị',
        raw: { data: { content: 'Chào chị', uidFrom: PHONE } },
        phone: PHONE,
      };
      log.info(GATEWAY_LOG.credentialsSaved, fields);
      log.info(GATEWAY_LOG.sessionState, {
        channelAccountId: PHONE, // not a UUID
        state: 'Chào chị' as never, // not a session state
        code: `PHONE_${PHONE}`, // not a stable code
        closeCode: Number(PHONE), // not a close code
        count: Number(PHONE),
      });
    });
    expect(lines[0]).toEqual(expect.objectContaining({ tenantId: T, droppedFields: 6 }));
    expect(lines[1]).toEqual(expect.objectContaining({ droppedFields: 5 }));
    expect(lines[1]).not.toHaveProperty('channelAccountId');
    expect(lines[1]).not.toHaveProperty('closeCode');
  });

  it('keeps only the type and code of SDK errors, never their text or stack', () => {
    const sdk = new ZaloApiError(`zpw_sek=COOKIE-SENTINEL for ${PHONE}: Chào chị`, -1401);
    const wrapped = new Error('IMEI-SENTINEL', { cause: sdk });
    const [line, bare] = logged((log) => {
      log.error(GATEWAY_LOG.childExited, { err: wrapped, closeCode: 3003 });
      log.error(GATEWAY_LOG.childExited, sdk);
    });
    expect(line?.err).toEqual({
      errorType: 'Error',
      causes: [{ errorType: 'ZaloApiError', code: -1401 }],
    });
    expect(bare?.err).toEqual({ errorType: 'ZaloApiError', code: -1401 });
  });

  it('accepts only gateway messages: free text and API messages become log.unlisted', () => {
    const lines = logged((log) => {
      log.info(`QR scanned by ${PHONE}` as never);
      log.info(LOG.requestCompleted as never, { route: '/customers/:id', method: 'GET' } as never);
      log.error(GATEWAY_LOG.configInvalid, { variables: ['ZALO_ACCOUNTS', 'zpw_sek=x'] });
    });
    expect(lines.map((l) => l.msg)).toEqual([LOG.unlisted, LOG.unlisted, 'gateway.config_invalid']);
    // API fields are not gateway fields.
    expect(lines[1]).toEqual(expect.objectContaining({ droppedFields: 2 }));
    expect(lines[2]?.variables).toEqual(['ZALO_ACCOUNTS']);
  });

  it('a child cannot bind fields outside the scope, and a line cannot override them', () => {
    const [line] = logged((log) => {
      const child = log.child({
        tenantId: T,
        channelAccountId: A,
        imei: 'IMEI-SENTINEL',
        // Declared fields, but not scope: a child never binds them.
        state: 'connected',
        code: 'BOUND',
      } as never);
      child.info(GATEWAY_LOG.started, { channelAccountId: R } as never);
    });
    expect(line).toEqual(expect.objectContaining({ channelAccountId: A, droppedFields: 1 }));
    expect(line).not.toHaveProperty('state');
    expect(line).not.toHaveProperty('code');
  });

  it('leaves the API logger on its own set', () => {
    const out = capture();
    createLogger('info', out).info(GATEWAY_LOG.started as never, { channelAccountId: A } as never);
    const line = JSON.parse(out.lines[0] ?? '') as Record<string, unknown>;
    expect(line).toEqual(
      expect.objectContaining({ service: 'api', msg: LOG.unlisted, droppedFields: 1 }),
    );
  });
});
