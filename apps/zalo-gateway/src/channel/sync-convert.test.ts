import { describe, expect, it } from 'vitest';
import { convertSync } from './sync-convert.js';

const msg = (o: Record<string, unknown>) => ({
  msgId: '100',
  cliMsgId: '1',
  uidFrom: 'peer1',
  ts: 1_760_000_000_000,
  msgType: 1,
  status: 1,
  content: 'xin chao',
  ...o,
});

describe('convertSync', () => {
  it('maps plain text to listener-shaped items and counts the rest', () => {
    const out = convertSync(
      {
        errors: [{ partition: 'x', code: 1 }],
        conversations: [
          {
            threadId: 'peer1',
            type: 0,
            messages: [msg({}), msg({ msgId: '101', uidFrom: 'me', content: 'da nhan' })],
          },
          {
            threadId: 'grp1',
            type: 1,
            messages: [
              msg({ msgId: '102' }),
              msg({ msgId: '103', content: '{"href":"x"}', msgType: 32 }),
            ],
          },
          { threadId: null, type: 0, messages: [msg({ msgId: '104' })] },
        ],
      },
      'me',
    );
    expect(out).toMatchObject({ conversations: 3, messages: 5, skipped: 2, errors: 1 });
    expect(out.types).toEqual({ '1': 4, '32': 1 });
    expect(out.user).toHaveLength(2);
    expect(out.group).toHaveLength(1);
    expect(out.user[1]).toMatchObject({
      type: 0,
      threadId: 'peer1',
      isSelf: true,
      data: { msgId: '101', uidFrom: 'me', idTo: 'peer1', ts: '1760000000000', msgType: 'webchat' },
    });
    expect(out.user[0]).toMatchObject({ isSelf: false, data: { idTo: 'me' } });
  });

  it('skips a message the phone has no global id for (no id is invented) and rejects malformed input', () => {
    const out = convertSync(
      {
        conversations: [
          { threadId: 'p', type: 0, messages: [msg({ msgId: '0', cliMsgId: '77' })] },
        ],
      },
      'me',
    );
    expect(out.user).toHaveLength(0);
    expect(out).toMatchObject({ messages: 1, skipped: 1 });
    expect(out.skips).toEqual({ PEER_OTHER_NO_ID: 1 });
    expect(convertSync(null, 'me').messages).toBe(0);
    expect(convertSync({ conversations: 'x' }, 'me').conversations).toBe(0);
  });

  it('counts why each message was skipped, by sender and kind, and never its content', () => {
    const mine = { uidFrom: 'me', msgType: 0 };
    const out = convertSync(
      {
        conversations: [
          {
            threadId: 'p',
            type: 0,
            messages: [
              msg({ ...mine, msgId: '0' }),
              msg({ ...mine, msgId: '0', content: '{"title":"SECRET","params":""}' }),
              msg({ ...mine, content: '{"title":"SECRET"}' }),
              msg({ ...mine, content: '{"href":"SECRET"}' }),
              msg({ msgType: 0, uidFrom: null }),
              msg({ msgType: 3, content: '{SECRET' }),
              msg({ msgType: 0, content: '' }),
              msg({ msgType: 0 }),
            ],
          },
          { threadId: null, type: 0, messages: [msg({ msgType: 0, ts: 'x' })] },
        ],
      },
      'me',
    );
    expect(out.skips).toEqual({
      SELF_TEXT_NO_ID: 1,
      SELF_TEXT_NO_ID_JSON_TITLE: 1,
      SELF_TEXT_JSON_TITLE: 1,
      SELF_TEXT_JSON: 1,
      UNKNOWN_TEXT_NO_SENDER: 1,
      PEER_OTHER_JSON: 1,
      PEER_TEXT_EMPTY: 1,
      PEER_TEXT_NO_THREAD_NO_TIME: 1,
    });
    expect(out.skipped).toBe(8);
    expect(JSON.stringify(out.skips)).not.toContain('SECRET');
  });
});
