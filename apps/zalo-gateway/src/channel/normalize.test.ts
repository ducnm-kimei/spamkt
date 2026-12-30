// Synthetic fixtures modelled on the zca-js 2.2.0 shapes recorded in the spike (REPORT.md items 2,
// 3, 10). No captured data: ids, names, URLs and file names are invented.
import { inboundMessageSchema, inboundRecallSchema, UNKNOWN_MSG_TYPE } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  MAX_TEXT,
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
};
const CUSTOMER = '1000000000000000001';
const SPA = '2000000000000000002';
const CDN = 'https://cdn.example.test/media';
// A 19-digit Zalo uid parsed as a JS number: already rounded (…800), so it must never become an id.
const UNSAFE_UID = Number('1234567890123456789');
const EMOJI = '😀'; // one code point, two UTF-16 units
const isWellFormed = (s: string) =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

function raw(
  overrides: Partial<RawZcaMessage['data']> = {},
  envelope: Partial<RawZcaMessage> = {},
): RawZcaMessage {
  return {
    type: 0,
    threadId: CUSTOMER,
    isSelf: false,
    ...envelope,
    data: {
      msgId: '7000000000001',
      cliMsgId: '1760000000000',
      uidFrom: CUSTOMER,
      dName: 'Khách Thử Nghiệm',
      msgType: 'webchat',
      ts: String(TS_MS),
      content: 'Xin chào spa',
      ...overrides,
    },
  };
}

const normalize = (input: unknown, extra: object = {}) =>
  normalizeMessage({ ...scope, ...extra }, input, RECEIVED_AT);

function ok(input: RawZcaMessage, extra: object = {}) {
  const result = normalize(input, extra);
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
    const { event, supported, truncated } = ok(raw());
    expect(supported).toBe(true);
    expect(truncated).toBe(false);
    expect(event).toEqual({
      type: 'message',
      ...scope,
      externalEventId: '7000000000001',
      cliMsgId: '1760000000000',
      threadType: 'user',
      threadId: CUSTOMER,
      senderUid: CUSTOMER,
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
      delivery: 'history',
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
  const card = (...actionIds: string[]) => ({
    title: 'x',
    action: 'show.profile',
    params: JSON.stringify({ actions: actionIds.map((actionId) => ({ actionId })) }),
  });
  it.each<[string, unknown, true | undefined]>([
    ['sticker offer', card('action.open.sendsticker'), true],
    ['reminder', card('action.open.reminder'), undefined],
    ['both', card('action.open.sendsticker', 'action.open.reminder'), undefined],
    ['no action', card(), undefined],
    ['broken params', { params: '{' }, undefined],
    ['no params', {}, undefined],
    ['text', 'x', undefined],
  ])('marks a card as automatic only for a %s', (_, content, automatic) => {
    expect(ok(raw({ msgType: 'chat.ecard', content })).event.automatic).toBe(automatic);
    expect(ok(raw({ msgType: 'chat.photo', content })).event.automatic).toBeUndefined();
  });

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

  it('drops non-http(s) URLs instead of passing them on, and flags the loss', () => {
    const { event, truncated } = ok(
      raw({
        msgType: 'chat.photo',
        content: { href: 'javascript:alert(1)', thumb: '/relative.jpg', description: 'Ảnh' },
      }),
    );
    expect(event.attachment).toMatchObject({ href: null, thumb: null, description: 'Ảnh' });
    expect(truncated).toBe(true);
  });

  it('keeps a message with a missing or invalid ts: ts is null, receivedAt orders it', () => {
    for (const ts of [undefined, 'yesterday', '', 0, -1, '0', '-1', 1e20]) {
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
    ['zero msgId', raw({ msgId: 0 }), 'missing_msg_id'],
    ['unsafe numeric thread', raw({}, { threadId: UNSAFE_UID }), 'missing_thread_id'],
    ['missing thread type', raw({}, { type: undefined }), 'missing_thread_type'],
    ['unknown thread type', raw({}, { type: 2 }), 'invalid_thread_type'],
  ])('rejects %s with a stable code and no payload text', (_, input, reason) => {
    const result = normalize(input);
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain('Xin chào');
  });

  it('rejects a scope that is not a valid account scope', () => {
    expect(normalize(raw(), { tenantId: 'not-a-uuid' })).toEqual({
      ok: false,
      reason: 'schema_mismatch',
    });
  });

  it('rejects an unreadable receive time', () => {
    expect(normalizeMessage(scope, raw(), 'now')).toEqual({ ok: false, reason: 'schema_mismatch' });
  });
});

describe('receivedAt is per call, not part of the reusable scope', () => {
  it('two events through the same scope keep their own receive times', () => {
    const later = new Date(TS_MS + 60_000).toISOString();
    const first = normalizeMessage(scope, raw(), RECEIVED_AT);
    const second = normalizeMessage(scope, raw({ msgId: '7000000000002' }), later);
    expect(first.ok && first.event.receivedAt).toBe(RECEIVED_AT);
    expect(second.ok && second.event.receivedAt).toBe(later);
    const recall = normalizeUndo(
      scope,
      { ...raw(), data: { msgId: '9', content: { globalMsgId: '7000000000001' } } },
      later,
    );
    expect(recall.ok && recall.event.receivedAt).toBe(later);
  });
});

// S3-15a (US-PUSH-03, brainstorm §3.1, invariant 4): the caller says how the item arrived; the
// default (no fourth argument) is the safe one, history, which is never pushed.
describe('normalizeMessage: delivery', () => {
  it('defaults to history with three arguments', () => {
    const result = normalizeMessage(scope, raw(), RECEIVED_AT);
    if (!result.ok) throw new Error(result.reason);
    expect(result.event.delivery).toBe('history');
  });

  it.each(['live', 'history'] as const)('keeps an explicit %s', (delivery) => {
    const result = normalizeMessage(scope, raw(), RECEIVED_AT, delivery);
    if (!result.ok) throw new Error(result.reason);
    expect(result.event.delivery).toBe(delivery);
    expect(inboundMessageSchema.parse(result.event)).toEqual(result.event);
  });

  it('a self-sent message keeps the delivery it was given', () => {
    const result = normalizeMessage(
      scope,
      raw({ uidFrom: SPA }, { isSelf: true }),
      RECEIVED_AT,
      'live',
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.event).toMatchObject({ origin: 'other_device', delivery: 'live' });
  });
});

describe('string ids must be positive integers', () => {
  it.each(['0', '-1', 'abc', '1.5', '1e5', '00', ' ', '12a'])('%j is never an id', (id) => {
    expect(normalize(raw({ msgId: id }))).toEqual({ ok: false, reason: 'missing_msg_id' });
    expect(normalize(raw({}, { threadId: id }))).toEqual({
      ok: false,
      reason: 'missing_thread_id',
    });
    const undoInput = { ...raw(), data: { msgId: '9', content: { globalMsgId: id } } };
    expect(normalizeUndo(scope, undoInput, RECEIVED_AT)).toEqual({
      ok: false,
      reason: 'missing_recalled_msg_id',
    });
    const { event } = ok(raw({ cliMsgId: id, quote: { globalMsgId: id } }));
    expect(event).toMatchObject({ cliMsgId: null, quoteMsgId: null });
  });

  it('trims surrounding spaces of a valid id', () => {
    expect(ok(raw({ msgId: ' 7000000000003 ' })).event.externalEventId).toBe('7000000000003');
  });
});

describe('length caps: by code point, never silent', () => {
  it('keeps webchat text longer than 10,000 characters whole', () => {
    const text = 'a'.repeat(15_000);
    const { event, truncated } = ok(raw({ content: text }));
    expect(event.text).toBe(text);
    expect(truncated).toBe(false);
  });

  it('text over the shared cap is cut by code point and flagged truncated', () => {
    const text = EMOJI.repeat(MAX_TEXT + 10);
    const { event, truncated } = ok(raw({ content: text }));
    expect(truncated).toBe(true);
    expect([...(event.text ?? '')]).toHaveLength(MAX_TEXT);
    expect(isWellFormed(event.text ?? '')).toBe(true);
  });

  it('text exactly at the cap is not flagged', () => {
    const { event, truncated } = ok(raw({ content: EMOJI.repeat(MAX_TEXT) }));
    expect(truncated).toBe(false);
    expect([...(event.text ?? '')]).toHaveLength(MAX_TEXT);
  });

  it('a display name of emoji is cut at 256 code points without splitting a pair', () => {
    const { event, truncated } = ok(raw({ dName: EMOJI.repeat(300) }));
    expect(event.senderName).toBe(EMOJI.repeat(256));
    expect(truncated).toBe(true);
    expect(ok(raw({ dName: 'x'.repeat(5_000) })).event.senderName).toBe('x'.repeat(256));
  });

  it('a long msgType is cut by code point and flagged', () => {
    const { event, truncated } = ok(raw({ msgType: `chat.${EMOJI.repeat(100)}` }));
    expect([...event.msgType]).toHaveLength(64);
    expect(isWellFormed(event.msgType)).toBe(true);
    expect(truncated).toBe(true);
  });

  it('an over-long URL or params is dropped (never cut into a broken value) and flagged', () => {
    const longUrl = `${CDN}/${'a'.repeat(2_100)}`;
    const { event, truncated } = ok(
      raw({ msgType: 'chat.photo', content: { href: longUrl, params: 'p'.repeat(2_100) } }),
    );
    expect(event.attachment).toBeNull(); // nothing usable left
    expect(truncated).toBe(true);
  });

  it.each(['zalo://open/123', 'tel:0900000000', '/relative/file.jpg', 42])(
    'a non-http(s) URL %j is dropped and flagged',
    (href) => {
      const content = { href, thumb: `${CDN}/t.jpg` };
      const { event, truncated } = ok(raw({ msgType: 'chat.photo', content }));
      expect(event.attachment).toMatchObject({ href: null, thumb: `${CDN}/t.jpg` });
      expect(truncated).toBe(true);
    },
  );

  it('a long caption is cut by code point and flagged', () => {
    const { event, truncated } = ok(
      raw({
        msgType: 'chat.photo',
        content: { href: `${CDN}/x`, description: EMOJI.repeat(2_500) },
      }),
    );
    expect(event.attachment?.description).toBe(EMOJI.repeat(2_000));
    expect(truncated).toBe(true);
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
    for (const id of [UNSAFE_UID, 1.5, -1, 0]) {
      const { event } = ok(raw({ cliMsgId: id, uidFrom: id, quote: { globalMsgId: id } }));
      expect(event).toMatchObject({ cliMsgId: null, senderUid: null, quoteMsgId: null });
    }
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
    expect(ok(raw({}, { type, threadId: '9000000000000000009' })).event).toMatchObject({
      threadType,
      threadId: '9000000000000000009',
    });
  });

  it('without a ThreadType, isGroup decides the thread kind (same rule as recalls)', () => {
    expect(ok(raw({}, { type: undefined, isGroup: true })).event.threadType).toBe('group');
    expect(ok(raw({}, { type: undefined, isGroup: false })).event.threadType).toBe('user');
  });

  it('type and isGroup that agree are accepted', () => {
    expect(ok(raw({}, { type: 1, isGroup: true })).event.threadType).toBe('group');
    expect(ok(raw({}, { type: 0, isGroup: false })).event.threadType).toBe('user');
  });

  it.each([
    [{ type: 0, isGroup: true }, 'conflicting_thread_type'],
    [{ type: 1, isGroup: false }, 'conflicting_thread_type'],
    [{ type: 0, isGroup: 'yes' }, 'invalid_thread_type'],
    [{ type: '1' }, 'invalid_thread_type'],
  ])('%j rejects instead of guessing a group', (envelope, reason) => {
    const input = raw({}, envelope as unknown as Partial<RawZcaMessage>);
    expect(normalize(input)).toEqual({ ok: false, reason });
    const undoInput = { ...input, data: { msgId: '9', content: { globalMsgId: '1' } } };
    expect(normalizeUndo(scope, undoInput, RECEIVED_AT)).toEqual({ ok: false, reason });
  });

  it('a self-sent message (selfListen) is outbound with provisional origin other_device', () => {
    const { event } = ok(raw({ uidFrom: SPA }, { isSelf: true }));
    expect(event).toMatchObject({
      direction: 'outbound',
      origin: 'other_device',
      externalMessageId: null,
      senderUid: SPA,
    });
  });

  it("without isSelf, a message from selfUid is the spa's own", () => {
    const input = { ...raw({ uidFrom: SPA }), isSelf: undefined };
    const result = normalize(input, { selfUid: SPA });
    if (!result.ok) throw new Error(result.reason);
    expect(result.event).toMatchObject({ direction: 'outbound', origin: 'other_device' });
    expect(result.event).not.toHaveProperty('selfUid');
  });

  it('an explicit isSelf: false wins over a matching (possibly stale) selfUid', () => {
    const { event } = ok(raw({ uidFrom: SPA }, { isSelf: false }), { selfUid: SPA });
    expect(event).toMatchObject({ direction: 'inbound', origin: 'customer' });
  });

  it('an explicit isSelf: true wins over a different selfUid', () => {
    const { event } = ok(raw({ uidFrom: CUSTOMER }, { isSelf: true }), { selfUid: SPA });
    expect(event).toMatchObject({ direction: 'outbound', origin: 'other_device' });
  });

  it('without isSelf, a known selfUid tells a customer message apart', () => {
    const input = { ...raw(), isSelf: undefined };
    const result = normalize(input, { selfUid: SPA });
    expect(result.ok && result.event).toMatchObject({ direction: 'inbound', origin: 'customer' });
  });

  it.each([
    ['missing isSelf, no selfUid', undefined, { uidFrom: SPA }, {}],
    ['non-boolean isSelf, no selfUid', 'yes', {}, {}],
    ['numeric isSelf, null selfUid', 2, {}, { selfUid: null }],
    ['missing isSelf, no sender', undefined, { uidFrom: undefined }, { selfUid: SPA }],
  ])('never guesses customer for %s: rejects for the dead-letter', (_, isSelf, data, extra) => {
    const input = { ...raw(data), isSelf } as unknown as RawZcaMessage;
    expect(normalize(input, extra)).toEqual({ ok: false, reason: 'missing_self_flag' });
  });

  it.each([
    [true, 'outbound'],
    [1, 'outbound'],
    ['1', 'outbound'],
    ['true', 'outbound'],
    [' TRUE ', 'outbound'],
    [false, 'inbound'],
    [0, 'inbound'],
    ['0', 'inbound'],
    ['false', 'inbound'],
  ] as const)('isSelf %j is read like a recall flag and wins over selfUid', (isSelf, direction) => {
    // selfUid points the other way, so only the explicit flag can produce `direction`.
    const uidFrom = direction === 'outbound' ? CUSTOMER : SPA;
    const input = { ...raw({ uidFrom }), isSelf } as unknown as RawZcaMessage;
    expect(ok(input, { selfUid: SPA }).event.direction).toBe(direction);
    expect(ok(input).event.direction).toBe(direction); // no selfUid needed either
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
      expect(normalize(bad)).toEqual({ ok: false, reason: 'schema_mismatch' });
      expect(normalizeUndo(scope, bad, RECEIVED_AT)).toEqual({
        ok: false,
        reason: 'schema_mismatch',
      });
    },
  );

  it('a null item in an old_messages batch does not abort the batch', () => {
    const batch: unknown[] = [raw(), null, raw({ msgId: '7000000000002' })];
    const results = batch.map((item) => normalize(item));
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
    threadId: CUSTOMER,
    isSelf: false,
    ...overrides,
    data: { msgId: '7000000000099', uidFrom: CUSTOMER, ts: String(TS_MS + 5000), content },
  });
  const recall = (input: unknown, extra: object = {}) =>
    normalizeUndo({ ...scope, ...extra }, input, RECEIVED_AT);

  it('maps content.globalMsgId to the recalled message id', () => {
    const result = recall(undo());
    if (!result.ok) throw new Error(result.reason);
    expect(inboundRecallSchema.parse(result.event)).toEqual({
      type: 'recall',
      ...scope,
      externalEventId: '7000000000099',
      recalledMsgId: '7000000000001',
      recalledCliMsgId: '1760000000000',
      threadType: 'user',
      threadId: CUSTOMER,
      senderUid: CUSTOMER,
      isSelf: false,
      ts: new Date(TS_MS + 5000).toISOString(),
      receivedAt: RECEIVED_AT,
    });
  });

  it('keeps a recall with an invalid ts: ts is null', () => {
    const input = undo();
    input.data.ts = 'garbage';
    const result = recall(input);
    if (!result.ok) throw new Error(result.reason);
    expect(result.event).toMatchObject({ ts: null, receivedAt: RECEIVED_AT });
  });

  it('a recall by the spa itself (CRM or phone) carries isSelf: true', () => {
    const result = recall(undo({ isSelf: true }));
    if (!result.ok) throw new Error(result.reason);
    expect(inboundRecallSchema.parse(result.event)).toMatchObject({
      isSelf: true,
      recalledMsgId: '7000000000001',
    });
  });

  it('an unreadable isSelf without a selfUid is null (the core resolves it), never guessed', () => {
    const input = { ...undo(), isSelf: 'yes' } as unknown as RawZcaUndo;
    const result = recall(input);
    expect(result.ok && result.event.isSelf).toBeNull();
  });

  it("a recall from selfUid is the spa's own even without isSelf", () => {
    const input = { ...undo(), isSelf: undefined };
    input.data.uidFrom = SPA;
    const result = recall(input, { selfUid: SPA });
    expect(result.ok && result.event.isSelf).toBe(true);
    expect(result.ok && result.event).not.toHaveProperty('selfUid');
  });

  it('an explicit isSelf: false wins over a matching selfUid', () => {
    const input = undo();
    input.data.uidFrom = SPA;
    const result = recall(input, { selfUid: SPA });
    expect(result.ok && result.event.isSelf).toBe(false);
  });

  it('keeps a recall without a sender: senderUid is null', () => {
    const input = undo();
    input.data.uidFrom = undefined;
    const result = recall(input);
    if (!result.ok) throw new Error(result.reason);
    expect(inboundRecallSchema.parse(result.event).senderUid).toBeNull();
  });

  it('recognizes a group recall by type or isGroup', () => {
    for (const envelope of [{ type: 1 }, { type: undefined, isGroup: true }]) {
      const result = recall(undo(envelope));
      expect(result.ok && result.event.threadType).toBe('group');
    }
  });

  it('rejects a recall whose thread kind is unknown instead of guessing user', () => {
    expect(recall(undo({ type: undefined }))).toEqual({
      ok: false,
      reason: 'missing_thread_type',
    });
  });

  it('rejects a recall without the original msgId', () => {
    expect(recall(undo({}, null))).toEqual({ ok: false, reason: 'missing_recalled_msg_id' });
    expect(recall(undo({}, { cliMsgId: '1' }))).toEqual({
      ok: false,
      reason: 'missing_recalled_msg_id',
    });
  });
});

describe('unserializable params never throw: dropped and flagged', () => {
  const circular: Record<string, unknown> = { a: 1 };
  circular.self = circular;
  const throwingToJSON = {
    toJSON() {
      throw new Error('boom');
    },
  };
  it.each([
    ['BigInt', { size: 10n }],
    ['circular', circular],
    ['throwing toJSON', throwingToJSON],
  ])('media params: %s', (_, params) => {
    const content = { href: `${CDN}/x`, params };
    let result: ReturnType<typeof normalize> | undefined;
    expect(() => (result = normalize(raw({ msgType: 'chat.photo', content })))).not.toThrow();
    if (!result?.ok) throw new Error('expected ok');
    expect(result.event.attachment).toMatchObject({ href: `${CDN}/x`, params: null });
    expect(result.truncated).toBe(true);
  });

  it.each([
    ['BigInt', { id: 10n }],
    ['throwing toJSON', { id: throwingToJSON }],
    ['circular', { catId: circular }],
  ])('sticker ids: %s → unsupported, message kept', (_, content) => {
    const result = ok(raw({ msgType: 'chat.sticker', content }));
    expect(result).toMatchObject({ supported: false, truncated: true });
    expect(result.event.attachment).toBeNull();
    expect(result.event.msgType).toBe('chat.sticker');
  });
});

describe('a sticker without catalogue ids', () => {
  it.each([{}, { id: null, catId: undefined }, { other: 1 }])('%j is unsupported', (content) => {
    const result = ok(raw({ msgType: 'chat.sticker', content }));
    expect(result).toMatchObject({ supported: false, truncated: false });
    expect(result.event.attachment).toBeNull();
  });
});

describe('an own message the phone has only a client id for', () => {
  const item = (data: object, isSelf = true) => ({
    type: 0,
    threadId: '777',
    isSelf,
    data: { msgType: 'webchat', content: 'chao', ts: '1760000000000', ...data },
  });
  const at = '2026-10-20T00:00:00.000Z';
  it('gets a local id built from the thread and the client id', () => {
    const r = normalizeMessage(scope, item({ clientOnly: true, cliMsgId: '1760000000001' }), at);
    expect(r).toMatchObject({
      ok: true,
      event: {
        externalEventId: 'cli.777.1760000000001',
        cliMsgId: '1760000000001',
        origin: 'other_device',
        delivery: 'history',
      },
    });
  });
  it.each([
    ['no flag', item({ cliMsgId: '5' })],
    ['no client id', item({ clientOnly: true })],
    ['client id 0', item({ clientOnly: true, cliMsgId: '0' })],
    ['not own', item({ clientOnly: true, cliMsgId: '5' }, false)],
  ])('still rejects one with %s', (_name, raw) => {
    expect(normalizeMessage(scope, raw, at)).toEqual({ ok: false, reason: 'missing_msg_id' });
  });
  it('uses the global id when there is one', () => {
    const r = normalizeMessage(scope, item({ clientOnly: true, msgId: '9', cliMsgId: '5' }), at);
    expect(r).toMatchObject({ ok: true, event: { externalEventId: '9' } });
  });
  it('passes the client id of a recalled message on', () => {
    const undo = { msgId: '9', content: { globalMsgId: '8', cliMsgId: '1760000000001' } };
    const r = normalizeUndo(scope, { ...item({}), data: undo }, at);
    expect(r).toMatchObject({
      ok: true,
      event: { recalledMsgId: '8', recalledCliMsgId: '1760000000001' },
    });
  });
});
