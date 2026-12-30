import { describe, expect, it } from 'vitest';
import { convertSync, SKIP_KEY } from './sync-convert.js';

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
    expect(out.skips).toEqual({ PEER_OTHER_ID: 1 });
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
              msg({ ...mine, msgId: '0', cliMsgId: '0' }),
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
      SELF_TEXT_ID: 1,
      SELF_TEXT_ID_TITLE: 1,
      SELF_TEXT_TITLE: 1,
      SELF_TEXT_JSON: 1,
      ANON_TEXT_SND: 1,
      PEER_OTHER_JSON: 1,
      PEER_TEXT_EMPTY: 1,
      PEER_TEXT_THR_TIME: 1,
    });
    expect(out.skipped).toBe(8);
    expect(JSON.stringify(out.skips)).not.toContain('SECRET');
  });

  it('keeps an own text without a global id under its client id, in private and group chats', () => {
    const own = { uidFrom: 'me', msgType: 0, msgId: '0' };
    const out = convertSync(
      {
        conversations: [
          { threadId: 'p', type: 0, messages: [msg({ ...own, cliMsgId: '1760000000001' })] },
          { threadId: 'g', type: 1, messages: [msg({ ...own, cliMsgId: '1760000000002' })] },
          {
            threadId: 'q',
            type: 0,
            messages: [
              msg({ ...own, cliMsgId: '0' }),
              msg({ ...own, cliMsgId: undefined }),
              // Someone else's message always has a global id: without one it stays skipped.
              msg({ msgType: 0, msgId: '0', cliMsgId: '1760000000003' }),
            ],
          },
        ],
      },
      'me',
    );
    expect(out.user).toEqual([
      {
        type: 0,
        threadId: 'p',
        isSelf: true,
        data: {
          clientOnly: true,
          cliMsgId: '1760000000001',
          uidFrom: 'me',
          idTo: 'p',
          ts: '1760000000000',
          msgType: 'webchat',
          content: 'xin chao',
        },
      },
    ]);
    expect(out.group).toHaveLength(1);
    expect(out.skips).toEqual({ SELF_TEXT_ID: 2, PEER_TEXT_ID: 1 });
  });

  it('describes the shape of a skipped attachment without any of its content', () => {
    const attach = (o: object, m: object = {}) =>
      msg({ msgType: 53, content: '', meta: { attachs: [o] }, ...m });
    const out = convertSync(
      {
        conversations: [
          {
            threadId: 'p',
            type: 0,
            messages: [
              attach({
                href: 'https://photo.zdn.vn/SECRET.JPG?x=1',
                thumb: 'https://SECRET/',
                title: 'SECRET',
                params: '{"SECRET":1}',
                extInfo: 'SECRET',
                description: 'SECRET',
                catId: 5,
                id: 6,
                type: 'SECRET',
              }),
              attach({ catId: 5, id: 6, type: '12' }, { msgType: 4, uidFrom: 'me', msgId: '0' }),
              attach({ href: 'http://x/SECRET.secret' }, { msgType: 99_999 }),
              attach({ title: 'SECRET.PDF' }),
              msg({ msgType: 3, content: '', meta: { attachs: [{}, {}] } }),
              msg({ msgType: 3, content: '', meta: { attachs: 'x' } }),
              msg({ msgType: 3, content: '' }),
            ],
          },
        ],
      },
      'me',
    );
    expect(out.skips).toEqual({
      M53_N1_HTIPDCE_JPG_AX: 1,
      M4_N1_OZC_NONE_A12: 1,
      M9999_N1_U_OTHER_A: 1,
      M53_N1_I_PDF_A: 1,
      M3_N2__NONE_A: 1,
      PEER_OTHER_EMPTY: 2,
    });
    expect(JSON.stringify(out)).not.toMatch(/secret/i);
    for (const k of Object.keys(out.skips)) expect(k).toMatch(SKIP_KEY);
  });
});
