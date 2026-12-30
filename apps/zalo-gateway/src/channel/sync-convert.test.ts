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
              msg({ ...mine, msgId: '0', cliMsgId: '0', status: 3 }),
              msg({
                ...mine,
                msgId: '0',
                status: 3,
                content: '{"title":"SECRET","params":""}',
              }),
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
      SELF_TEXT_ID_CLI: 1,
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
    const own = { uidFrom: 'me', msgType: 0, msgId: '0', status: 3 };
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
              // Never left the phone (failed, sending) or not known to have.
              msg({ ...own, status: 1 }),
              msg({ ...own, status: 2 }),
              msg({ ...own, status: 0 }),
              // Not a plain text: its attachment would be lost.
              msg({ ...own, msgType: 32, meta: { attachs: [{ href: 'https://x/a.jpg' }] } }),
              msg({ ...own, msgType: 32, meta: { attachs: [{ thumb: 'https://x/a.jpg' }] } }),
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
    expect(out.skips).toEqual({
      SELF_TEXT_ID_CLI: 2,
      PEER_TEXT_ID: 1,
      SELF_TEXT_ID_STB: 1,
      SELF_TEXT_ID_STC: 1,
      SELF_TEXT_ID_STA: 1,
      MDC_NB_OZH_JPG_A_STD: 1,
      MDC_NB_OZT_NONE_A_STD: 1,
    });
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
              attach(
                { catId: 5, id: 6, type: '12', title: 'SECRET.mp4' },
                { msgType: 4, uidFrom: 'me', msgId: '0' },
              ),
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
      // Digits are letters (0 = A … 9 = J): M53, one attachment, status 1.
      MFD_NB_HTIPDCE_JPG_AX_STB: 1,
      ME_NB_OZIC_MPE_ABC_STB: 1,
      MJJJJ_NB_U_OTHER_A_STB: 1,
      MFD_NB_I_PDF_A_STB: 1,
      MD_NC__NONE_A_STB: 1,
      PEER_OTHER_EMPTY: 2,
    });
    expect(JSON.stringify(out)).not.toMatch(/secret/i);
    for (const k of Object.keys(out.skips)) expect(k).toMatch(SKIP_KEY);
    // The longest key passes the IPC check and, with `SKIP_`, the logger's 40 characters.
    const longest = convertSync(
      {
        conversations: [
          {
            threadId: 'p',
            type: 0,
            messages: [
              msg({
                uidFrom: 'me',
                msgId: '0',
                msgType: 99_999,
                meta: {
                  attachs: Array(12).fill({
                    href: 'https://x/a.unknown',
                    thumb: 'https://x',
                    title: 't',
                    params: 'p',
                    description: 'd',
                    catId: 1,
                    id: 1,
                    extInfo: 'e',
                    type: '9999',
                  }),
                },
              }),
            ],
          },
        ],
      },
      'me',
    );
    expect(Object.keys(longest.skips)).toEqual(['MJJJJ_NJ_OZHTIPDCE_OTHER_AJJJJ_STB']);
    expect(Object.keys(longest.skips)[0]).toMatch(SKIP_KEY);
  });

  it('keeps an own type 0 text whatever extra entry comes with it, no other type', () => {
    const own = { uidFrom: 'me', msgId: '0', cliMsgId: '1760000000001', status: 4 };
    const out = convertSync(
      {
        conversations: [
          {
            threadId: 'g',
            type: 1,
            messages: [
              // The phone puts an entry next to a plain text too.
              msg({ ...own, msgType: 0, meta: { attachs: [{ params: '{}' }] } }),
              msg({ ...own, msgType: 0, meta: { attachs: [{ href: 'https://x/', thumb: 'x' }] } }),
              // Another type with any entry may be a file without an address: it would be lost.
              msg({ ...own, msgType: 3, meta: { attachs: [{ title: 'x.pdf', params: '{}' }] } }),
              msg({ ...own, msgType: 36, meta: { attachs: [] } }),
            ],
          },
        ],
      },
      'me',
    );
    expect(Object.values(out.skips)).toEqual([1]);
    expect(out.group).toHaveLength(3);
  });

  it('never stores a sticker as its text code', () => {
    const out = convertSync(
      {
        conversations: [
          {
            threadId: 'p',
            type: 0,
            messages: [
              msg({ msgType: 10, content: '[^22423,10296^]' }),
              msg({ msgType: 10, content: '[^1,2^]', uidFrom: 'me', msgId: '0', status: 4 }),
              // A person may type the same characters.
              msg({ msgType: 0, content: '[^1,2^]' }),
            ],
          },
        ],
      },
      'me',
    );
    expect(out.user).toHaveLength(1);
    expect(out.skips).toEqual({ PEER_OTHER_STK: 1, SELF_OTHER_ID_STK: 1 });
  });

  it('cuts a key with every failed check to what the IPC and the logger accept', () => {
    const bad = { msgId: '0', cliMsgId: '0', uidFrom: 'me', ts: 'x', msgType: 10, status: 1 };
    const out = convertSync(
      {
        conversations: [{ threadId: null, messages: [msg({ ...bad, content: '{"title":"a"}' })] }],
      },
      'me',
    );
    const [key] = Object.keys(out.skips);
    expect(key).toMatch(SKIP_KEY);
  });

  it('takes an own photo with a link the chat can show, with or without a global id', () => {
    const own = { uidFrom: 'me', msgType: 4, content: '', status: 3 };
    const entry = (params: object) => ({
      attachs: [
        {
          href: 'https://a.zdn.vn/x.jxl',
          thumb: 'https://a.zdn.vn/t.jpg',
          params: JSON.stringify(params),
        },
      ],
    });
    const out = convertSync(
      {
        conversations: [
          {
            threadId: 'p',
            type: 0,
            messages: [
              msg({
                ...own,
                msgId: '0',
                cliMsgId: '1760000000001',
                meta: entry({ hd: 'https://a.zdn.vn/h.jpg' }),
              }),
              msg({ ...own, msgId: '77', meta: entry({ hd: 'https://a.zdn.vn/h.jxl' }) }),
              // Only JXL, not delivered, or someone else's: left out.
              msg({ ...own, msgId: '78', meta: { attachs: [{ href: 'https://a.zdn.vn/x.jxl' }] } }),
              msg({ ...own, msgId: '79', status: 1, meta: entry({}) }),
              msg({ ...own, msgId: '80', uidFrom: 'peer1', meta: entry({}) }),
            ],
          },
        ],
      },
      'me',
    );
    expect(out.user).toMatchObject([
      {
        data: {
          clientOnly: true,
          msgType: 'chat.photo',
          content: { href: 'https://a.zdn.vn/h.jpg', thumb: 'https://a.zdn.vn/t.jpg' },
        },
      },
      { data: { msgId: '77', content: { href: 'https://a.zdn.vn/t.jpg' } } },
    ]);
    expect(out.skipped).toBe(3);
    expect(out.skips.PHOTO_H_NONE_L_JXL_T_NONE).toBe(1);
  });

  it('never turns an own photo without its picture into a text, nor takes a foreign link', () => {
    const own = { uidFrom: 'me', msgType: 4, content: 'truoc va sau', status: 3 };
    const out = convertSync(
      {
        conversations: [
          {
            threadId: 'p',
            type: 0,
            messages: [
              msg({ ...own, msgId: '81', meta: { attachs: [{ href: 'https://a.zdn.vn/x.jxl' }] } }),
              msg({ ...own, msgId: '82', status: 1, meta: { attachs: [{}] } }),
              msg({
                ...own,
                msgId: '83',
                meta: {
                  attachs: [
                    {
                      href: 'https://a.zdn.vn/ok.jpg',
                      params: JSON.stringify({
                        hd: 'https://evil.example/h.jpg',
                        rawUrl: 'http://a.zdn.vn/r.jpg',
                      }),
                    },
                    {},
                  ],
                },
              }),
            ],
          },
        ],
      },
      'me',
    );
    expect(out.user).toMatchObject([
      {
        data: { msgId: '83', content: { href: 'https://a.zdn.vn/ok.jpg', title: 'truoc va sau' } },
      },
    ]);
    expect(out.skipped).toBe(2);
    expect(out.skips.PHOTO_EXTRA).toBe(1);
  });
});
