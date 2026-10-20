// Synthetic fixtures modelled on the zca-js 2.2.0 shapes recorded in the spike (REPORT.md items 2,
// 3, 10). No captured data: ids, names, URLs and file names are invented.
import { inboundMessageSchema, inboundRecallSchema, UNKNOWN_MSG_TYPE } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  normalizeMessage,
  normalizeUndo,
  SUPPORTED_MSG_TYPES,
  type RawZcaMessage,
  type RawZcaUndo,
} from './normalize.js';

const TS_MS = 1_760_000_000_000; // 2025-10-09T08:53:20.000Z
const TS_ISO = new Date(TS_MS).toISOString();
const RECEIVED_AT = new Date(TS_MS + 250).toISOString();
const scope = {
  tenantId: '0199a000-0000-7000-8000-000000000001',
  channelAccountId: '0199a000-0000-7000-8000-0000000000a1',
  receivedAt: RECEIVED_AT,
};
const CDN = 'https://cdn.example.test/media';
// A 19-digit Zalo uid parsed as a JS number: already rounded (…800), so it must never become an id.
const UNSAFE_UID = Number('1234567890123456789');

function raw(
  overrides: Partial<RawZcaMessage['data']> = {},
  envelope: Partial<RawZcaMessage> = {},
): RawZcaMessage {
  return {
    type: 0,
    threadId: 'uid-customer-1',
    isSelf: false,
    ...envelope,
    data: {
      msgId: '7000000000001',
      cliMsgId: '1760000000000',
      uidFrom: 'uid-customer-1',
      dName: 'Khách Thử Nghiệm',
      msgType: 'webchat',
      ts: String(TS_MS),
      content: 'Xin chào spa',
      ...overrides,
    },
  };
}

function ok(input: RawZcaMessage) {
  const result = normalizeMessage(scope, input);
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
  expect(inboundMessageSchema.parse(result.event)).toEqual(result.event);
  return result;
}

const media = (params: unknown, title = '') => ({
  title,
  description: '',
  href: `${CDN}/file-1`,
  thumb: `${CDN}/thumb-1.jpg`,
  params,
});

describe('normalizeMessage: each msgType from the spike', () => {
  it('webchat: text, inbound from a customer, UTC timestamp, scope from config', () => {
    const { event, supported } = ok(raw());
    expect(supported).toBe(true);
    expect(event).toEqual({
      type: 'message',
      ...scope,
      externalEventId: '7000000000001',
      cliMsgId: '1760000000000',
      threadType: 'user',
      threadId: 'uid-customer-1',
      senderUid: 'uid-customer-1',
      senderName: 'Khách Thử Nghiệm',
      direction: 'inbound',
      origin: 'customer',
      externalMessageId: null,
      msgType: 'webchat',
      ts: TS_ISO,
      receivedAt: RECEIVED_AT,
      quoteMsgId: null,
      text: 'Xin chào spa',
      attachment: null,
    });
    expect(event.ts?.endsWith('Z')).toBe(true);
  });

  it('chat.sticker: catalogue ids in params, no link', () => {
    const { event } = ok(
      raw({ msgType: 'chat.sticker', content: { id: 501, catId: 12, type: 7 } }),
    );
    expect(event.text).toBeNull();
    expect(event.attachment).toEqual({
      href: null,
      thumb: null,
      description: null,
      params: '{"id":501,"catId":12,"type":7}',
    });
  });

  it.each([
    ['chat.photo', media('{"width":800,"height":600}'), null, '{"width":800,"height":600}'],
    [
      'chat.video.msg',
      media('{"duration":12000,"fileSize":2048}'),
      null,
      '{"duration":12000,"fileSize":2048}',
    ],
    [
      'share.file',
      media({ fileExt: 'pdf', fileSize: '1024', checksum: 'c0ffee' }, 'bang-gia.pdf'),
      'bang-gia.pdf',
      '{"fileExt":"pdf","fileSize":"1024","checksum":"c0ffee"}',
    ],
    [
      'chat.voice',
      media('{"duration":4000,"fileSize":5500,"m4a":1}'),
      null,
      '{"duration":4000,"fileSize":5500,"m4a":1}',
    ],
  ])(
    '%s: CDN href, thumb and params kept as an opaque string',
    (msgType, content, text, params) => {
      const { event, supported } = ok(raw({ msgType, content }));
      expect(supported).toBe(true);
      expect(event.msgType).toBe(msgType);
      expect(event.text).toBe(text);
      expect(event.attachment).toEqual({
        href: `${CDN}/file-1`,
        thumb: `${CDN}/thumb-1.jpg`,
        description: null,
        params,
      });
    },
  );

  it('chat.recommended: link-shaped content keeps title, href and description', () => {
    const { event } = ok(
      raw({
        msgType: 'chat.recommended',
        content: {
          title: 'Ưu đãi tháng 10',
          href: 'https://spa.example.test/uu-dai',
          thumb: '',
          description: 'Mô tả',
          params: '',
        },
      }),
    );
    expect(event.text).toBe('Ưu đãi tháng 10');
    expect(event.attachment).toEqual({
      href: 'https://spa.example.test/uu-dai',
      thumb: null,
      description: 'Mô tả',
      params: null,
    });
  });

  it('covers every supported type', () => {
    expect([...SUPPORTED_MSG_TYPES].sort()).toEqual(
      [
        'chat.photo',
        'chat.recommended',
        'chat.sticker',
        'chat.video.msg',
        'chat.voice',
        'share.file',
        'webchat',
      ].sort(),
    );
    // The list is a literal union, so a typo in a supported type fails to compile.
    // @ts-expect-error 'chat.unknown' is not a supported type
    const typo: (typeof SUPPORTED_MSG_TYPES)[number] = 'chat.unknown';
    expect(typo).toBe('chat.unknown');
  });
});

describe('normalizeMessage: unknown and malformed content', () => {
  it('keeps an unknown msgType without interpreting its content', () => {
    const { event, supported } = ok(
      raw({ msgType: 'chat.location.new', content: { lat: 10.7, lng: 106.6, title: 'x' } }),
    );
    expect(supported).toBe(false);
    expect(event.msgType).toBe('chat.location.new');
    expect(event.text).toBeNull();
    expect(event.attachment).toBeNull();
  });

  it('maps a missing or empty msgType to UNKNOWN_MSG_TYPE', () => {
    for (const msgType of [undefined, '', '   ', 42]) {
      const { event, supported } = ok(raw({ msgType }));
      expect(supported).toBe(false);
      expect(event.msgType).toBe(UNKNOWN_MSG_TYPE);
    }
  });

  it('keeps a message without a sender (invariant 4): senderUid is null, not a rejection', () => {
    for (const uidFrom of [undefined, '', '   ']) {
      const { event } = ok(raw({ uidFrom }));
      expect(event).toMatchObject({
        senderUid: null,
        direction: 'inbound',
        origin: 'customer',
        text: 'Xin chào spa',
      });
    }
    const self = ok(raw({ uidFrom: undefined }, { isSelf: true })).event;
    expect(self).toMatchObject({ senderUid: null, direction: 'outbound', origin: 'other_device' });
  });

  it('a known type with the wrong content shape becomes unsupported, not an error', () => {
    expect(ok(raw({ msgType: 'webchat', content: { title: 'x' } })).supported).toBe(false);
    expect(ok(raw({ msgType: 'chat.photo', content: 'not an object' })).supported).toBe(false);
  });

  it('drops non-http(s) URLs instead of passing them on', () => {
    const { event } = ok(
      raw({
        msgType: 'chat.photo',
        content: { href: 'javascript:alert(1)', thumb: '/relative.jpg' },
      }),
    );
    expect(event.attachment).toMatchObject({ href: null, thumb: null });
  });

  it('keeps a message with a missing or invalid ts: ts is null, receivedAt orders it', () => {
    for (const ts of [undefined, 'yesterday', '', 0, -1, 1e20]) {
      const { event } = ok(raw({ ts }));
      expect(event).toMatchObject({ ts: null, receivedAt: RECEIVED_AT, text: 'Xin chào spa' });
    }
  });

  it('a payload with extra unknown fields is still normalized', () => {
    const input = raw({ extraField: { nested: true } } as Partial<RawZcaMessage['data']>);
    expect(ok({ ...input, futureFlag: 1 } as RawZcaMessage).event.text).toBe('Xin chào spa');
  });

  it.each([
    ['missing msgId', raw({ msgId: undefined }), 'missing_msg_id'],
    ['empty msgId', raw({ msgId: '  ' }), 'missing_msg_id'],
    ['missing thread', raw({}, { threadId: '' }), 'missing_thread_id'],
    ['unsafe numeric msgId', raw({ msgId: UNSAFE_UID }), 'missing_msg_id'],
    ['fractional msgId', raw({ msgId: 1.5 }), 'missing_msg_id'],
    ['negative msgId', raw({ msgId: -1 }), 'missing_msg_id'],
    ['unsafe numeric thread', raw({}, { threadId: UNSAFE_UID }), 'missing_thread_id'],
    ['missing thread type', raw({}, { type: undefined }), 'missing_thread_type'],
    ['unknown thread type', raw({}, { type: 2 }), 'missing_thread_type'],
  ])('rejects %s with a stable code and no payload text', (_, input, reason) => {
    const result = normalizeMessage(scope, input);
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain('Xin chào');
  });

  it('rejects a scope that is not a valid account scope or receive time', () => {
    for (const bad of [{ tenantId: 'not-a-uuid' }, { receivedAt: 'now' }]) {
      expect(normalizeMessage({ ...scope, ...bad }, raw())).toEqual({
        ok: false,
        reason: 'schema_mismatch',
      });
    }
  });
});

describe('normalizeMessage: ids, threads, direction and quotes', () => {
  it('accepts numeric and string ids alike', () => {
    const { event } = ok(
      raw({ msgId: 7000000000002, cliMsgId: 1760000000001, uidFrom: 42 }, { threadId: 42 }),
    );
    expect(event).toMatchObject({
      externalEventId: '7000000000002',
      cliMsgId: '1760000000001',
      senderUid: '42',
      threadId: '42',
    });
    expect(ok(raw({ ts: TS_MS })).event.ts).toBe(TS_ISO);
  });

  it('never stringifies an inexact numeric id: optional ids become null', () => {
    for (const id of [UNSAFE_UID, 1.5, -1]) {
      const { event } = ok(raw({ cliMsgId: id, uidFrom: id, quote: { globalMsgId: id } }));
      expect(event).toMatchObject({ cliMsgId: null, senderUid: null, quoteMsgId: null });
    }
  });

  it('caps a long display name at 256 characters', () => {
    expect(ok(raw({ dName: 'x'.repeat(5_000) })).event.senderName).toBe('x'.repeat(256));
  });

  it('maps an empty cliMsgId and a missing display name to null', () => {
    const { event } = ok(raw({ cliMsgId: '', dName: undefined }));
    expect(event.cliMsgId).toBeNull();
    expect(event.senderName).toBeNull();
  });

  it.each([
    [0, 'user'],
    [1, 'group'],
  ] as const)('zca ThreadType %d → %s', (type, threadType) => {
    expect(ok(raw({}, { type, threadId: 'thread-9' })).event).toMatchObject({
      threadType,
      threadId: 'thread-9',
    });
  });

  it('without a ThreadType, isGroup decides the thread kind (same rule as recalls)', () => {
    expect(ok(raw({}, { type: undefined, isGroup: true })).event.threadType).toBe('group');
    expect(ok(raw({}, { type: undefined, isGroup: false })).event.threadType).toBe('user');
  });

  it('a self-sent message (selfListen) is outbound with provisional origin other_device', () => {
    const { event } = ok(raw({ uidFrom: 'uid-spa' }, { isSelf: true }));
    expect(event).toMatchObject({
      direction: 'outbound',
      origin: 'other_device',
      externalMessageId: null,
      senderUid: 'uid-spa',
    });
  });

  it.each([
    ['isSelf missing', {}],
    ['isSelf false', { isSelf: false }],
  ])("a message from selfUid is the spa's own (%s)", (_, envelope) => {
    const input = { ...raw({ uidFrom: 'uid-spa' }), isSelf: undefined, ...envelope };
    const result = normalizeMessage({ ...scope, selfUid: 'uid-spa' }, input);
    if (!result.ok) throw new Error(result.reason);
    expect(result.event).toMatchObject({ direction: 'outbound', origin: 'other_device' });
    expect(result.event).not.toHaveProperty('selfUid');
  });

  it('without isSelf, a known selfUid tells a customer message apart', () => {
    const input = { ...raw(), isSelf: undefined };
    const result = normalizeMessage({ ...scope, selfUid: 'uid-spa' }, input);
    expect(result.ok && result.event).toMatchObject({ direction: 'inbound', origin: 'customer' });
  });

  it.each([
    ['missing isSelf, no selfUid', undefined, { uidFrom: 'uid-spa' }, {}],
    ['non-boolean isSelf, no selfUid', 'yes', {}, {}],
    ['numeric isSelf, null selfUid', 1, {}, { selfUid: null }],
    ['missing isSelf, no sender', undefined, { uidFrom: undefined }, { selfUid: 'uid-spa' }],
  ])('never guesses customer for %s: rejects for the dead-letter', (_, isSelf, data, extra) => {
    const input = { ...raw(data), isSelf } as unknown as RawZcaMessage;
    expect(normalizeMessage({ ...scope, ...extra }, input)).toEqual({
      ok: false,
      reason: 'missing_self_flag',
    });
  });

  it('a quote carries the globalMsgId of the quoted message', () => {
    expect(ok(raw({ quote: { globalMsgId: 7000000000000 } })).event.quoteMsgId).toBe(
      '7000000000000',
    );
    expect(ok(raw({ quote: null })).event.quoteMsgId).toBeNull();
  });
});

describe('non-object raw input', () => {
  it.each([null, undefined, 42, 'text', [], [raw()]])(
    '%j is schema_mismatch, never a throw',
    (bad) => {
      expect(normalizeMessage(scope, bad)).toEqual({ ok: false, reason: 'schema_mismatch' });
      expect(normalizeUndo(scope, bad)).toEqual({ ok: false, reason: 'schema_mismatch' });
    },
  );

  it('a null item in an old_messages batch does not abort the batch', () => {
    const batch: unknown[] = [raw(), null, raw({ msgId: '7000000000002' })];
    const results = batch.map((item) => normalizeMessage(scope, item));
    expect(results.map((r) => (r.ok ? r.event.externalEventId : r.reason))).toEqual([
      '7000000000001',
      'schema_mismatch',
      '7000000000002',
    ]);
  });
});

describe('normalizeUndo (recall)', () => {
  const undo = (
    overrides: Partial<RawZcaUndo> = {},
    content: RawZcaUndo['data']['content'] = {
      globalMsgId: '7000000000001',
      cliMsgId: '1760000000000',
    },
  ): RawZcaUndo => ({
    type: 0,
    threadId: 'uid-customer-1',
    isSelf: false,
    ...overrides,
    data: { msgId: '7000000000099', uidFrom: 'uid-customer-1', ts: String(TS_MS + 5000), content },
  });

  it('maps content.globalMsgId to the recalled message id', () => {
    const result = normalizeUndo(scope, undo());
    if (!result.ok) throw new Error(result.reason);
    expect(inboundRecallSchema.parse(result.event)).toEqual({
      type: 'recall',
      ...scope,
      externalEventId: '7000000000099',
      recalledMsgId: '7000000000001',
      threadType: 'user',
      threadId: 'uid-customer-1',
      senderUid: 'uid-customer-1',
      isSelf: false,
      ts: new Date(TS_MS + 5000).toISOString(),
      receivedAt: RECEIVED_AT,
    });
  });

  it('keeps a recall with an invalid ts: ts is null', () => {
    const input = undo();
    input.data.ts = 'garbage';
    const result = normalizeUndo(scope, input);
    if (!result.ok) throw new Error(result.reason);
    expect(result.event).toMatchObject({ ts: null, receivedAt: RECEIVED_AT });
  });

  it('a recall by the spa itself (CRM or phone) carries isSelf: true', () => {
    const result = normalizeUndo(scope, undo({ isSelf: true }));
    if (!result.ok) throw new Error(result.reason);
    expect(inboundRecallSchema.parse(result.event)).toMatchObject({
      isSelf: true,
      recalledMsgId: '7000000000001',
    });
  });

  it('a non-boolean isSelf without a selfUid rejects instead of guessing a customer recall', () => {
    const input = { ...undo(), isSelf: 'yes' } as unknown as RawZcaUndo;
    expect(normalizeUndo(scope, input)).toEqual({ ok: false, reason: 'missing_self_flag' });
  });

  it("a recall from selfUid is the spa's own even without isSelf", () => {
    const input = { ...undo(), isSelf: undefined };
    input.data.uidFrom = 'uid-spa';
    const result = normalizeUndo({ ...scope, selfUid: 'uid-spa' }, input);
    expect(result.ok && result.event.isSelf).toBe(true);
  });

  it('keeps a recall without a sender: senderUid is null', () => {
    const input = undo();
    input.data.uidFrom = undefined;
    const result = normalizeUndo(scope, input);
    if (!result.ok) throw new Error(result.reason);
    expect(inboundRecallSchema.parse(result.event).senderUid).toBeNull();
  });

  it('recognizes a group recall by type or isGroup', () => {
    for (const envelope of [{ type: 1 }, { type: undefined, isGroup: true }]) {
      const result = normalizeUndo(scope, undo(envelope));
      expect(result.ok && result.event.threadType).toBe('group');
    }
  });

  it('rejects a recall whose thread kind is unknown instead of guessing user', () => {
    expect(normalizeUndo(scope, undo({ type: undefined }))).toEqual({
      ok: false,
      reason: 'missing_thread_type',
    });
  });

  it('rejects a recall without the original msgId', () => {
    expect(normalizeUndo(scope, undo({}, null))).toEqual({
      ok: false,
      reason: 'missing_recalled_msg_id',
    });
    expect(normalizeUndo(scope, undo({}, { cliMsgId: '1' }))).toEqual({
      ok: false,
      reason: 'missing_recalled_msg_id',
    });
  });
});
