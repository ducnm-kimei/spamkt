import { describe, expect, expectTypeOf, it } from 'vitest';
import * as shared from '@spamkt/shared';
import {
  DEFAULT_MEDIA_MAX_BYTES,
  SEND_TEXT_MAX,
  sendContentSchema,
  SESSION_STATES,
  UNKNOWN_MSG_TYPE,
  UNKNOWN_STATUS_REASON,
  accountScopeSchema,
  inboundEventSchema,
  inboundMessageSchema,
  inboundRecallSchema,
  mediaDownloadOptionsSchema,
  mediaRefSchema,
  phoneLookupRequestSchema,
  phoneLookupResultSchema,
  toUtcInstant,
  sendCommandSchema,
  sendResultSchema,
  sessionStatusEventSchema,
  sessionStatusSchema,
  type AccountScope,
  type InboundMessage,
  type SendCommand,
} from '@spamkt/shared';

const TENANT = '0192f0a0-0000-7000-8000-000000000001';
const ACCOUNT_A = '0192f0a0-0000-7000-8000-00000000000a';
const MSG_ID = '0192f0a0-0000-7000-8000-0000000000f1';
const RECEIVED = '2026-10-19T03:00:01.000Z';
const lookupScope = { tenantId: TENANT, channelAccountId: ACCOUNT_A };

describe('phone lookup contracts', () => {
  it.each([
    ['0912345678', '+84912345678'],
    ['+1 (650) 253-0000', '+16502530000'],
    ['+442079460958', '+442079460958'],
  ])('normalizes %s to %s with VN only as the default region', (phone, canonical) => {
    expect(phoneLookupRequestSchema.parse({ ...lookupScope, phone }).phone).toBe(canonical);
  });

  it.each(['', '0901', 'not a phone', '+999123456789'])('rejects invalid phone %j', (phone) => {
    expect(phoneLookupRequestSchema.safeParse({ ...lookupScope, phone }).success).toBe(false);
  });

  it.each([
    { uid: 'u1', globalId: 'g1' },
    { uid: 'u1', globalId: null },
  ])('accepts a fully bound success: %j', (identity) => {
    const result = { ...lookupScope, phone: '+16502530000', status: 'found', ...identity };
    expect(phoneLookupResultSchema.parse(result)).toEqual(result);
  });

  it.each([
    { uid: '' },
    { uid: ' ' },
    { uid: 123 },
    { globalId: undefined },
    { phone: '0912345678' },
    { tenantId: undefined },
    { channelAccountId: undefined },
  ])('rejects a malformed success binding %j', (override) => {
    expect(
      phoneLookupResultSchema.safeParse({
        ...lookupScope,
        phone: '+84912345678',
        status: 'found',
        uid: 'u1',
        globalId: null,
        ...override,
      }).success,
    ).toBe(false);
  });
});
const scopeA: AccountScope = {
  tenantId: TENANT,
  channelAccountId: ACCOUNT_A,
  kind: 'zalo_personal',
};

/** Raw gateway output: plain data, so tests can also build invalid shapes. */
function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message',
    tenantId: TENANT,
    channelAccountId: ACCOUNT_A,
    externalEventId: '7700001',
    cliMsgId: '1700000000001',
    threadType: 'user',
    threadId: '4400001',
    senderUid: '4400001',
    senderName: 'Khách A',
    direction: 'inbound',
    origin: 'customer',
    externalMessageId: null,
    msgType: 'webchat',
    ts: '2026-10-19T03:00:00.000Z',
    receivedAt: RECEIVED,
    quoteMsgId: null,
    text: 'Chào spa',
    attachment: null,
    ...overrides,
  };
}

function command(overrides: Partial<SendCommand> = {}): SendCommand {
  return {
    tenantId: TENANT,
    channelAccountId: ACCOUNT_A,
    externalMessageId: MSG_ID,
    origin: 'staff',
    priority: 'manual',
    threadType: 'user',
    threadId: '4400001',
    content: { type: 'text', text: 'Dạ spa chào chị' },
    quoteMsgId: null,
    ...overrides,
  };
}

const photo = {
  href: 'https://cdn.example.test/p.jpg',
  thumb: 'https://cdn.example.test/t.jpg',
  description: null,
  params: '{"width":800}',
};

describe('inbound messages', () => {
  it.each(['webchat', 'chat.sticker', 'chat.photo', 'chat.video.msg', 'share.file', 'chat.voice'])(
    'accepts a %s message',
    (msgType) => {
      const attachment = msgType === 'webchat' ? null : photo;
      expect(inboundEventSchema.parse(message({ msgType, attachment }))).toMatchObject({ msgType });
    },
  );

  it('keeps unknown msgTypes, quotes and group threads', () => {
    const parsed = inboundEventSchema.parse(
      message({ msgType: 'chat.todo.new', threadType: 'group', quoteMsgId: '7700000', text: null }),
    );
    expect(parsed).toMatchObject({ msgType: 'chat.todo.new', threadType: 'group' });
  });

  // Invariant 4: rejecting a real message over a cosmetic field would lose it.
  it('never rejects a message over cosmetic fields', () => {
    const parsed = inboundMessageSchema.parse({
      ...message(),
      msgType: null,
      cliMsgId: '',
      senderUid: '',
      senderName: 42,
      quoteMsgId: null,
      attachment: { href: 'not a url', thumb: '', description: '', params: null, size: 3 },
    });
    expect(parsed).toMatchObject({
      msgType: UNKNOWN_MSG_TYPE,
      cliMsgId: null,
      senderUid: null,
      senderName: null,
      attachment: { href: 'not a url', thumb: null, description: null, params: null },
    });
    expect(inboundMessageSchema.parse(message({ msgType: ' ' })).msgType).toBe('unknown');
    expect(
      inboundMessageSchema.parse(message({ attachment: { ...photo, thumb: '' } })),
    ).toMatchObject({ attachment: { href: photo.href, thumb: null } });
  });

  // The spike's summarizeContent() returns `{ text }` for strings and `{}` for null content.
  it('keeps a message without attachment or text keys', () => {
    const plain = message();
    delete plain.attachment;
    expect(inboundMessageSchema.parse(plain)).toMatchObject({ text: 'Chào spa', attachment: null });
    delete plain.text;
    expect(inboundMessageSchema.parse(plain)).toMatchObject({ text: null, attachment: null });
    for (const attachment of ['x', 42, [1]]) {
      expect(inboundMessageSchema.parse(message({ attachment })).attachment).toBeNull();
    }
    // No usable field: a consumer checking `attachment !== null` must not see a media message.
    for (const attachment of [{}, { href: '', thumb: 42, description: ' ', params: null }]) {
      expect(inboundMessageSchema.parse(message({ attachment })).attachment).toBeNull();
    }
  });

  it('reads a missing externalMessageId as null for customer and other_device', () => {
    for (const fields of [
      { direction: 'inbound', origin: 'customer' },
      { direction: 'outbound', origin: 'other_device' },
    ]) {
      const raw = message(fields);
      delete raw.externalMessageId;
      expect(inboundMessageSchema.parse(raw).externalMessageId).toBeNull();
    }
    const ours = message({ direction: 'outbound', origin: 'staff' });
    delete ours.externalMessageId;
    expect(inboundMessageSchema.parse(ours)).toMatchObject({ origin: 'other_device' });
  });

  // S3-15a (US-PUSH-03, brainstorm §3.1, invariant 4): only an explicit 'live' is live; anything
  // else (stream entries from before the field, an older gateway, junk) is history, never pushed,
  // and never rejects the message.
  it.each([
    ['live', 'live'],
    ['history', 'history'],
    [undefined, 'history'],
    [null, 'history'],
    ['LIVE', 'history'],
    [1, 'history'],
  ] as const)('reads delivery %j as %s', (delivery, expected) => {
    const raw = message({ delivery });
    if (delivery === undefined) delete raw.delivery;
    const parsed = inboundMessageSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.delivery).toBe(expected);
    expect(inboundEventSchema.parse(raw)).toMatchObject({ type: 'message', delivery: expected });
  });

  it('exports the delivery values', () => {
    expect(shared.MESSAGE_DELIVERIES).toEqual(['live', 'history']);
    expectTypeOf<shared.MessageDelivery>().toEqualTypeOf<'live' | 'history'>();
    expectTypeOf<InboundMessage['delivery']>().toEqualTypeOf<shared.MessageDelivery>();
  });

  it('converts integer ids to strings instead of dropping them', () => {
    const parsed = inboundMessageSchema.parse(
      message({ externalEventId: 7700001, threadId: 4400001, senderUid: 4400001, cliMsgId: 17 }),
    );
    expect(parsed).toMatchObject({
      externalEventId: '7700001',
      threadId: '4400001',
      senderUid: '4400001',
      cliMsgId: '17',
    });
    expect(inboundMessageSchema.parse(message({ quoteMsgId: 1.5 })).quoteMsgId).toBeNull();
    expect(inboundMessageSchema.safeParse(message({ threadId: Number.NaN })).success).toBe(false);
    // Real Zalo ids (~19 digits) must arrive as strings; numbers above 2^53 already lost digits.
    for (const threadId of [-1, Number('2063512936018393520'), Number.MAX_SAFE_INTEGER + 1]) {
      expect(inboundMessageSchema.safeParse(message({ threadId })).success).toBe(false);
    }
    expect(inboundMessageSchema.parse(message({ threadId: '2063512936018393520' })).threadId).toBe(
      '2063512936018393520',
    );
    expect(inboundMessageSchema.parse(message({ senderUid: -5 })).senderUid).toBeNull();
  });

  it('strips unknown keys instead of rejecting', () => {
    const parsed = inboundEventSchema.parse(message({ provider: 'zalo_personal', cookie: 'x' }));
    expect(parsed).not.toHaveProperty('provider');
    expect(parsed).not.toHaveProperty('cookie');
  });

  it('keeps a message whose provider ts is missing or invalid; receivedAt is required', () => {
    for (const ts of [undefined, null, '', 'yesterday', '2026-10-19T10:00:00', {}, -9e15]) {
      const parsed = inboundMessageSchema.parse(message({ ts }));
      expect(parsed).toMatchObject({ ts: null, receivedAt: RECEIVED });
      expect(parsed.ts ?? parsed.receivedAt).toBe(RECEIVED);
    }
    expect(inboundMessageSchema.safeParse(message({ receivedAt: undefined })).success).toBe(false);
  });

  it('normalizes a provider ts with a UTC offset to Z', () => {
    for (const ts of ['2026-10-19T10:00:00+07:00', '2026-10-19T03:00:00Z']) {
      expect(inboundMessageSchema.parse(message({ ts })).ts).toBe('2026-10-19T03:00:00.000Z');
    }
    // Normalizing must not produce an expanded-year string: out of range → null.
    expect(inboundMessageSchema.parse(message({ ts: '9999-12-31T23:59:59-23:59' })).ts).toBeNull();
  });

  it('normalizes receivedAt and status at with a UTC offset; rejects them out of range', () => {
    const local = '2026-10-19T10:00:01+07:00';
    expect(inboundMessageSchema.parse(message({ receivedAt: local })).receivedAt).toBe(RECEIVED);
    const status = { type: 'status', tenantId: TENANT, channelAccountId: ACCOUNT_A };
    const alert = { ...status, state: 'taken_over', at: local };
    expect(inboundEventSchema.parse(alert)).toMatchObject({ at: RECEIVED });
    const far = '9999-12-31T23:59:59-23:59';
    expect(inboundMessageSchema.safeParse(message({ receivedAt: far })).success).toBe(false);
    expect(inboundEventSchema.safeParse({ ...alert, at: far }).success).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing channelAccountId', { channelAccountId: undefined }],
    ['a non-uuid tenantId', { tenantId: 'tenant-1' }],
    ['an empty externalEventId', { externalEventId: ' ' }],
    ['a missing threadId', { threadId: null }],
    ['an unknown threadType', { threadType: 'channel' }],
    ['an unknown origin', { origin: 'crm' }],
  ])('rejects a message with %s', (_label, overrides) => {
    expect(inboundEventSchema.safeParse(message(overrides)).success).toBe(false);
  });

  it('requires direction and origin to agree; degrades a stray externalMessageId', () => {
    const ok = [
      { direction: 'inbound', origin: 'customer', externalMessageId: null },
      { direction: 'outbound', origin: 'staff', externalMessageId: MSG_ID },
      { direction: 'outbound', origin: 'campaign', externalMessageId: MSG_ID },
      // An outbound echo the gateway could not correlate: typed on the spa's phone.
      { direction: 'outbound', origin: 'other_device', externalMessageId: null },
    ] as const;
    for (const fields of ok)
      expect(inboundMessageSchema.parse(message(fields))).toMatchObject(fields);
    // direction follows origin: a missing or contradicting one is derived, never a rejection.
    const derived = [
      [{ direction: 'inbound', origin: 'staff', externalMessageId: MSG_ID }, 'outbound'],
      [{ direction: 'inbound', origin: 'other_device' }, 'outbound'],
      [{ direction: 'outbound', origin: 'customer' }, 'inbound'],
      [{ direction: undefined, origin: 'customer' }, 'inbound'],
    ] as const;
    for (const [fields, direction] of derived) {
      expect(inboundEventSchema.parse(message(fields))).toMatchObject({ direction });
    }
    // A stray id on customer/other_device is dropped; a staff/campaign echo without a uuid is an
    // unmatched echo (other_device). The message is kept either way (invariant 4).
    const theirs = { externalMessageId: null };
    const degrade = [
      [{ direction: 'inbound', origin: 'customer', externalMessageId: MSG_ID }, theirs],
      [{ direction: 'outbound', origin: 'other_device', externalMessageId: MSG_ID }, theirs],
      [
        { direction: 'outbound', origin: 'staff', externalMessageId: null },
        { origin: 'other_device' },
      ],
      [
        { direction: 'outbound', origin: 'campaign', externalMessageId: 'x' },
        { origin: 'other_device' },
      ],
    ] as const;
    for (const [fields, expected] of degrade) {
      expect(inboundEventSchema.parse(message(fields))).toMatchObject({ ...theirs, ...expected });
    }
  });

  it('ties externalMessageId to origin in the type', () => {
    type Ours = Extract<InboundMessage, { origin: 'staff' | 'campaign' }>;
    type Theirs = Extract<InboundMessage, { origin: 'customer' | 'other_device' }>;
    expectTypeOf<Ours['externalMessageId']>().toEqualTypeOf<string>();
    expectTypeOf<Ours['direction']>().toEqualTypeOf<'outbound'>();
    expectTypeOf<Theirs['externalMessageId']>().toEqualTypeOf<null>();
    expectTypeOf<
      Extract<InboundMessage, { origin: 'customer' }>['direction']
    >().toEqualTypeOf<'inbound'>();
  });
});

describe('recall, status and scope', () => {
  const at = '2026-10-19T03:00:00.000Z';
  const scope = { tenantId: TENANT, channelAccountId: ACCOUNT_A };
  const recall = {
    type: 'recall',
    ...scope,
    externalEventId: '7700009',
    recalledMsgId: '7700001',
    threadType: 'user',
    threadId: '4400001',
    senderUid: 'uid-spa',
    isSelf: true,
    ts: at,
    receivedAt: RECEIVED,
  };
  const status = { ...scope, reason: null, closeCode: null, lastProbeAt: at, at };

  it('carries isSelf on recalls; coerces zca flags, else falls back to senderUid', () => {
    expect(inboundEventSchema.parse(recall)).toMatchObject({ type: 'recall', isSelf: true });
    for (const isSelf of [1, 'true', '1', 'TRUE', ' True ']) {
      expect(inboundRecallSchema.parse({ ...recall, isSelf }).isSelf).toBe(true);
    }
    for (const isSelf of ['0', 'FALSE']) {
      const own = { ...recall, isSelf, selfUid: 'uid-spa' };
      expect(inboundRecallSchema.parse(own).isSelf).toBe(false);
    }
    // Missing or unrecognized: the spa's own uid as sender means the spa recalled it.
    for (const isSelf of [undefined, 'yes']) {
      const own = { ...recall, isSelf, selfUid: 'uid-spa' };
      expect(inboundRecallSchema.parse(own)).not.toHaveProperty('selfUid');
      expect(inboundRecallSchema.parse(own).isSelf).toBe(true);
      expect(inboundRecallSchema.parse({ ...own, senderUid: 'uid-khach' }).isSelf).toBe(false);
      // Unknown sender or selfUid: null, resolved by the core from the recalled row's direction.
      expect(inboundRecallSchema.parse({ ...own, senderUid: null }).isSelf).toBeNull();
      expect(inboundRecallSchema.parse({ ...own, selfUid: null }).isSelf).toBeNull();
    }
    for (const isSelf of [0, 'false']) {
      expect(inboundEventSchema.parse({ ...recall, isSelf })).toMatchObject({ isSelf: false });
    }
    for (const isSelf of [undefined, null, 2, 'yes', {}]) {
      expect(inboundEventSchema.parse({ ...recall, isSelf })).toMatchObject({ isSelf: null });
    }
    const missing: Record<string, unknown> = { ...recall };
    delete missing.isSelf;
    expect(inboundRecallSchema.parse(missing).isSelf).toBeNull();
  });

  it('keeps recalls with a bad ts and strips unknown keys on recalls and status', () => {
    const parsed = inboundRecallSchema.parse({ ...recall, ts: 'bad', provider: 'zalo_personal' });
    expect(parsed).toMatchObject({ ts: null, receivedAt: RECEIVED });
    expect(parsed).not.toHaveProperty('provider');
    const event = { type: 'status', ...status, state: 'connected', provider: 'zalo_personal' };
    expect(inboundEventSchema.parse(event)).not.toHaveProperty('provider');
  });

  it('accepts every session state and the optional selfUid', () => {
    for (const state of SESSION_STATES) {
      expect(sessionStatusSchema.parse({ ...status, state }).state).toBe(state);
    }
    const base = { ...status, state: 'connected' };
    expect(sessionStatusSchema.parse({ ...base, selfUid: 'uid-spa' }).selfUid).toBe('uid-spa');
    expect(accountScopeSchema.parse({ ...scopeA, selfUid: 'uid-spa' }).selfUid).toBe('uid-spa');
    expect(sessionStatusSchema.safeParse({ ...base, state: 'starting' }).success).toBe(false);
  });

  // Owner decision 20/10: keep the transition; lastProbeAt null means "not probed yet".
  it('keeps a connected status whose lastProbeAt is missing or malformed', () => {
    for (const lastProbeAt of [undefined, null, 'yesterday', {}, Number.NaN]) {
      const event = { type: 'status', ...status, state: 'connected', lastProbeAt };
      expect(inboundEventSchema.parse(event)).toMatchObject({
        type: 'status',
        state: 'connected',
        lastProbeAt: null,
      });
      expect(sessionStatusEventSchema.parse(event).lastProbeAt).toBeNull();
      expect(sessionStatusSchema.parse({ ...status, state: 'connected', lastProbeAt }).state).toBe(
        'connected',
      );
    }
    expect(sessionStatusSchema.parse({ ...status, state: 'connected' }).lastProbeAt).toBe(at);
  });

  // Invariant 4: a malformed detail must not lose a taken_over/blocked alert.
  it('keeps status events with a bad reason, closeCode or lastProbeAt', () => {
    for (const state of ['taken_over', 'blocked', 'disconnected'] as const) {
      const event = {
        type: 'status',
        ...status,
        state,
        reason: 'Error: socket closed at ws://...',
        closeCode: '3000',
        lastProbeAt: 'yesterday',
      };
      expect(inboundEventSchema.parse(event)).toMatchObject({
        type: 'status',
        state,
        reason: UNKNOWN_STATUS_REASON,
        closeCode: null,
        lastProbeAt: null,
      });
    }
    const sparse = { type: 'status', ...scope, state: 'blocked', at };
    expect(inboundEventSchema.parse(sparse)).toMatchObject({
      reason: null,
      closeCode: null,
      lastProbeAt: null,
    });
    for (const closeCode of [1.5, Number.POSITIVE_INFINITY, Number.NaN, 0, 1, 999, 5000, -1006]) {
      expect(
        sessionStatusSchema.parse({ ...status, state: 'taken_over', closeCode }).closeCode,
      ).toBe(null);
    }
    const ok = { ...status, state: 'taken_over', reason: 'listener_closed', closeCode: 3000 };
    expect(sessionStatusSchema.parse(ok)).toMatchObject({
      reason: 'listener_closed',
      closeCode: 3000,
    });
    for (const closeCode of [1000, 1006, 4999])
      expect(sessionStatusSchema.parse({ ...ok, closeCode }).closeCode).toBe(closeCode);
    expect(sessionStatusSchema.parse({ ...ok, selfUid: 4400001 }).selfUid).toBe('4400001');
    expect(sessionStatusSchema.parse({ ...ok, selfUid: '' }).selfUid).toBeNull();
  });

  it('rejects an invalid selfUid in the account scope', () => {
    expect(accountScopeSchema.parse({ ...scopeA, selfUid: null }).selfUid).toBeNull();
    expect(accountScopeSchema.parse({ ...scopeA, selfUid: 4400001 }).selfUid).toBe('4400001');
    for (const selfUid of ['', ' ', 'x'.repeat(129), 1.5, true, {}]) {
      expect(accountScopeSchema.safeParse({ ...scopeA, selfUid }).success).toBe(false);
    }
  });

  it('defaults and caps maxBytes for media downloads', () => {
    expect(mediaDownloadOptionsSchema.parse(undefined)).toEqual({
      maxBytes: DEFAULT_MEDIA_MAX_BYTES,
    });
    expect(mediaDownloadOptionsSchema.parse({})).toEqual({ maxBytes: DEFAULT_MEDIA_MAX_BYTES });
    expect(mediaDownloadOptionsSchema.parse({ maxBytes: 1024 })).toEqual({ maxBytes: 1024 });
    expect(mediaDownloadOptionsSchema.parse({ maxBytes: DEFAULT_MEDIA_MAX_BYTES * 4 })).toEqual({
      maxBytes: DEFAULT_MEDIA_MAX_BYTES,
    });
    for (const maxBytes of [Number.POSITIVE_INFINITY, Number.NaN, 1.5, 0, -1, '1024', null]) {
      expect(mediaDownloadOptionsSchema.safeParse({ maxBytes }).success).toBe(false);
    }
  });

  it('reserves zalo_oa and rejects other channel kinds', () => {
    expect(accountScopeSchema.parse({ ...scopeA, kind: 'zalo_oa' }).kind).toBe('zalo_oa');
    expect(accountScopeSchema.safeParse({ ...scopeA, kind: 'facebook' }).success).toBe(false);
  });

  it('requires tenantId and an https href on media refs', () => {
    const ref = { ...scope, externalEventId: '7700001', href: photo.href };
    expect(mediaRefSchema.parse(ref)).toEqual(ref);
    expect(mediaRefSchema.safeParse({ ...ref, tenantId: undefined }).success).toBe(false);
    for (const href of [
      'file:///etc/passwd',
      'http://169.254.169.254/latest/meta-data/',
      'http://cdn.example.test/p.jpg',
      'data:image/png;base64,AAAA',
      'https://169.254.169.254/latest',
      'https://2130706433/',
      'https://[::1]/x',
      'https://localhost:6379/',
      'https://LOCALHOST./',
      'https://redis.localhost/',
      'https://a:b@cdn.example.test/x',
      'https://cdn.example.test@evil.test/',
      '',
      'not a url',
    ]) {
      expect(mediaRefSchema.safeParse({ ...ref, href }).success).toBe(false);
    }
  });

  it('keeps FakeChannel out of the root barrel', () => {
    expect('FakeChannel' in shared).toBe(false);
  });
});

describe('send commands and results', () => {
  it('requires a uuid externalMessageId and a send origin', () => {
    expect(sendCommandSchema.parse(command()).externalMessageId).toBe(MSG_ID);
    for (const bad of [
      { externalMessageId: undefined },
      { externalMessageId: 'abc' },
      { origin: 'customer' },
      { origin: 'other_device' },
      { priority: 'urgent' },
      { content: { type: 'text', text: ' \n\t ' } },
      { content: { type: 'text', text: 'x'.repeat(4001) } },
      { content: { type: 'text', text: 'Chào\u0000chị' } },
      { content: { type: 'text', text: 'Chào\ud83d' } },
      { content: { type: 'text', text: '\ude00' } },
      { channelAccountId: undefined },
      // Outgoing commands stay strict: an unknown key is a caller bug.
      { provider: 'zalo_personal' },
    ]) {
      expect(sendCommandSchema.safeParse({ ...command(), ...bad }).success).toBe(false);
    }
  });

  it('counts the outbound text limit in code points, like inbound', () => {
    expect(SEND_TEXT_MAX).toBe(4000);
    const ok = command({ content: { type: 'text', text: '😀'.repeat(4000) } });
    expect(sendCommandSchema.safeParse(ok).success).toBe(true);
    const long = command({ content: { type: 'text', text: '😀'.repeat(4001) } });
    expect(sendCommandSchema.safeParse(long).success).toBe(false);
  });

  it('sends the text exactly as written, without trimming', () => {
    const text = '   1. Bước một\n2. Bước hai\n';
    expect(sendCommandSchema.parse(command({ content: { type: 'text', text } })).content).toEqual({
      type: 'text',
      text,
    });
  });

  it('accepts one image descriptor and rejects malformed MIME type, size or digest', () => {
    const image = {
      type: 'image' as const,
      mimeType: 'image/png' as const,
      sizeBytes: 1200,
      sha256: 'a'.repeat(64),
    };
    expect(sendCommandSchema.parse(command({ content: image })).content).toEqual(image);
    for (const content of [
      { ...image, mimeType: 'image/svg+xml' },
      { ...image, sizeBytes: 0 },
      { ...image, sizeBytes: 25 * 1024 * 1024 + 1 },
      { ...image, sha256: 'A'.repeat(64) },
      { ...image, sha256: 'a'.repeat(63) },
      { ...image, objectKey: 'tenants/x' },
    ]) {
      expect(
        sendCommandSchema.safeParse(command({ content: content as SendCommand['content'] }))
          .success,
      ).toBe(false);
    }
  });

  it('validates send results', () => {
    const base = { tenantId: TENANT, channelAccountId: ACCOUNT_A, externalMessageId: MSG_ID };
    const failed = (error: string, retryable: boolean) =>
      sendResultSchema.safeParse({ status: 'failed', ...base, error, retryable }).success;
    expect(failed('blocked', false)).toBe(true);
    expect(failed('temporary', true)).toBe(true);
    // A NON_RETRYABLE error is never retried: an inconsistent flag is normalized, not rejected.
    // `unknown` is ambiguous (the send may have reached the customer): reconciled, never retried.
    for (const error of [
      'blocked',
      'invalid_recipient',
      'unknown',
      'quote_unsupported',
      'invalid_command',
    ]) {
      const parsed = sendResultSchema.parse({ status: 'failed', ...base, error, retryable: true });
      expect(parsed).toMatchObject({ status: 'failed', error, retryable: false });
    }
    const sent = { status: 'sent', ...base, externalEventId: '7700002', sentAt: RECEIVED };
    expect(sendResultSchema.safeParse(sent).success).toBe(true);
    // zca can succeed without msgId: still `sent`, never a retry that duplicates the message.
    expect(sendResultSchema.parse({ ...sent, externalEventId: null })).toMatchObject({
      status: 'sent',
      externalEventId: null,
    });
    // JSON drops undefined keys: a missing msgId or cliMsgId still parses as a `sent` result.
    const noId: Record<string, unknown> = { ...sent };
    delete noId.externalEventId;
    expect(sendResultSchema.parse(noId)).toMatchObject({ externalEventId: null, cliMsgId: null });
    expect(sendResultSchema.parse({ ...noId, cliMsgId: '1700000000002' })).toMatchObject({
      externalEventId: null,
      cliMsgId: '1700000000002',
    });
    expect(sendResultSchema.safeParse({ ...sent, tenantId: undefined }).success).toBe(false);
    // A successful send always parses: malformed ids and sentAt degrade, unknown keys are stripped.
    for (const bad of [{ externalEventId: '' }, { cliMsgId: 2 ** 60 }, { sentAt: 'x' }, { x: 1 }]) {
      expect(sendResultSchema.parse({ ...sent, ...bad })).toMatchObject({ status: 'sent' });
    }
    expect(sendResultSchema.parse({ status: 'sent', ...base })).toMatchObject({
      externalEventId: null,
      cliMsgId: null,
      sentAt: null,
    });
    expect(sendResultSchema.parse({ status: 'failed', ...base, error: 'x' })).toMatchObject({
      error: 'unknown',
      retryable: false,
    });
  });

  const refused = {
    status: 'failed',
    tenantId: TENANT,
    channelAccountId: ACCOUNT_A,
    externalMessageId: MSG_ID,
    error: 'unknown',
    retryable: false,
  };

  it.each([216, -3])('keeps the numeric provider code %s of a failed send', (sdkCode) => {
    expect(sendResultSchema.parse({ ...refused, sdkCode })).toMatchObject({ sdkCode });
  });

  it('adds no code to a failed send without one', () => {
    expect(sendResultSchema.parse(refused)).not.toHaveProperty('sdkCode');
  });

  it.each(['x', 1.5, 1e9])('drops the unusable code %s without rejecting the result', (sdkCode) => {
    const parsed = sendResultSchema.safeParse({ ...refused, sdkCode });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ status: 'failed', error: 'unknown' });
    expect((parsed.data as { sdkCode?: number }).sdkCode).toBeUndefined();
  });
});

// Invariant 4: every non-identity field takes any value without dropping the event or throwing.
const HOSTILE: unknown[] = [
  undefined,
  null,
  '',
  ' ',
  0,
  -1,
  1.5,
  2 ** 60,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  'x'.repeat(100_000),
  '😀'.repeat(30_000),
  {},
  [],
  { toString: 'x' },
  true,
];

describe('never drops, never throws', () => {
  const at = '2026-10-19T03:00:00.000Z';
  const scope = { tenantId: TENANT, channelAccountId: ACCOUNT_A };
  const cases: [string, { safeParse: (v: unknown) => { success: boolean } }, object, string[]][] = [
    [
      'message',
      inboundEventSchema,
      message({ direction: 'outbound', origin: 'staff', externalMessageId: MSG_ID }),
      [
        'cliMsgId',
        'senderUid',
        'senderName',
        'msgType',
        'ts',
        'quoteMsgId',
        'text',
        'attachment',
        'externalMessageId',
        'direction',
      ],
    ],
    [
      'recall',
      inboundEventSchema,
      {
        type: 'recall',
        ...scope,
        externalEventId: '7700009',
        recalledMsgId: '7700001',
        threadType: 'user',
        threadId: '4400001',
        senderUid: 'u',
        isSelf: true,
        selfUid: 'u',
        ts: at,
        receivedAt: RECEIVED,
      },
      ['senderUid', 'isSelf', 'selfUid', 'ts'],
    ],
    [
      'status',
      inboundEventSchema,
      {
        type: 'status',
        ...scope,
        state: 'blocked',
        reason: 'x',
        closeCode: 1,
        lastProbeAt: at,
        at,
      },
      ['selfUid', 'reason', 'closeCode', 'lastProbeAt'],
    ],
    [
      'sent result',
      sendResultSchema,
      { status: 'sent', ...scope, externalMessageId: MSG_ID, externalEventId: '1', sentAt: at },
      ['externalEventId', 'cliMsgId', 'sentAt'],
    ],
    [
      'failed result',
      sendResultSchema,
      {
        status: 'failed',
        ...scope,
        externalMessageId: MSG_ID,
        error: 'temporary',
        retryable: true,
      },
      ['error', 'retryable'],
    ],
  ];

  it.each(cases)('keeps a %s whatever its optional fields hold', (_name, schema, base, fields) => {
    for (const field of fields) {
      for (const value of HOSTILE) {
        expect(
          schema.safeParse({ ...base, [field]: value }).success,
          `${field}=${typeof value}`,
        ).toBe(true);
      }
    }
    for (const value of HOSTILE) {
      expect(
        schema.safeParse({ ...base, ...Object.fromEntries(fields.map((f) => [f, value])) }).success,
      ).toBe(true);
    }
  });

  it('cuts long inbound text instead of rejecting it', () => {
    const parsed = inboundMessageSchema.parse(
      message({ text: '😀'.repeat(30_000), senderName: 'a'.repeat(5000) }),
    );
    expect(Array.from(parsed.text ?? '')).toHaveLength(20_000);
    expect(parsed.senderName).toHaveLength(2000);
  });

  it('rejects only the identity fields, and never throws', () => {
    const required = [
      'type',
      'tenantId',
      'channelAccountId',
      'externalEventId',
      'threadType',
      'threadId',
      'origin',
      'receivedAt',
    ];
    for (const field of required) {
      for (const value of [undefined, '', 'x'.repeat(100_000), {}, Number.NaN]) {
        expect(() => inboundEventSchema.safeParse(message({ [field]: value }))).not.toThrow();
        expect(inboundEventSchema.safeParse(message({ [field]: value })).success).toBe(false);
      }
    }
    for (const value of [null, 42, {}, 'not a url', '']) {
      expect(() =>
        mediaRefSchema.safeParse({ ...scope, externalEventId: '1', href: value }),
      ).not.toThrow();
    }
  });

  it('reads timestamps with any explicit zone and refuses local or out-of-range ones', () => {
    const utc = '2026-10-20T03:00:00.000Z';
    for (const v of [
      '2026-10-20T10:00:00+07:00',
      '2026-10-20T10:00:00+0700',
      '2026-10-20T10:00:00+07',
      '2026-10-20T10:00+07:00',
      '2026-10-20T03:00Z',
      '2026-10-20T03:00:00.000123z',
      // zca's native ts: epoch milliseconds, as a number or a numeric string.
      Date.parse(utc),
      String(Date.parse(utc)),
    ]) {
      expect(toUtcInstant(v), String(v)).toBe(utc);
    }
    expect(inboundMessageSchema.parse(message({ ts: String(Date.parse(utc)) })).ts).toBe(utc);
    expect(inboundMessageSchema.parse(message({ receivedAt: Date.parse(utc) })).receivedAt).toBe(
      utc,
    );
    for (const v of [
      '2026-10-20T10:00:00',
      '2026-10-20',
      'Oct 20 2026 10:00 GMT+7',
      '9999-12-31T23:59:59-23:59',
      '2026-13-01T00:00Z',
      '2026-10-20T25:00Z',
      // Calendar roll-over is refused, not shifted to another day.
      '2026-02-30T00:00Z',
      '2026-10-20T24:00Z',
      '2026-10-20T10:60+07:00',
      '',
      Number.NaN,
      9e15,
    ]) {
      expect(toUtcInstant(v), String(v)).toBeNull();
    }
  });
});

describe('system origin stays inside the core', () => {
  it('accepts system in chat DTO origins', () => {
    expect(shared.messageOriginSchema.parse('system')).toBe('system');
  });
  it('rejects system in gateway commands and events', () => {
    expect(shared.sendOriginSchema.safeParse('system').success).toBe(false);
    expect(sendCommandSchema.safeParse({ ...command(), origin: 'system' }).success).toBe(false);
    expect(
      inboundMessageSchema.safeParse(
        message({ origin: 'system', direction: 'outbound', externalMessageId: MSG_ID }),
      ).success,
    ).toBe(false);
  });
});

describe('image content caption (US-CMP-26)', () => {
  const image = {
    type: 'image',
    mimeType: 'image/jpeg',
    sizeBytes: 3,
    sha256: 'a'.repeat(64),
  } as const;
  const parse = (extra: object) => sendContentSchema.safeParse({ ...image, ...extra }).success;

  it('is optional and follows the text rules', () => {
    expect(parse({})).toBe(true);
    expect(parse({ caption: 'Chào chị' })).toBe(true);
    for (const caption of ['', '   ', 'a'.repeat(4001), 'a\u0000', '\ud800', null])
      expect(parse({ caption })).toBe(false);
  });
});
