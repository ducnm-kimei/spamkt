import { describe, expect, it } from 'vitest';
import {
  customerTimelinePageSchema,
  customerTimelineQuerySchema,
  TIMELINE_KINDS,
  TIMELINE_PAGE_MAX,
  timelineItemSchema,
} from './customer-timeline.ts';

const id = '019a0000-0000-7000-8000-000000000001';
const note = {
  kind: 'customer_note',
  id,
  at: '2026-11-10T08:15:30.123Z',
  author: { id, name: 'Lan' },
  body: 'Khach thich tra gung',
};

describe('customer timeline contract (S3-13a)', () => {
  it('lists the kinds in byte order', () => {
    expect([...TIMELINE_KINDS]).toEqual([...TIMELINE_KINDS].sort());
    expect(TIMELINE_PAGE_MAX).toBe(30);
    expect(TIMELINE_KINDS[TIMELINE_KINDS.indexOf('assignee') + 1]).toBe('campaign');
  });

  it('parses campaign items (S7-13): name or null, sent/failed only, no extra keys', () => {
    const base = { kind: 'campaign', id, at: '2026-11-10T08:15:30.123Z', status: 'sent' };
    expect(timelineItemSchema.parse({ ...base, campaignName: 'Tet' }).kind).toBe('campaign');
    expect(timelineItemSchema.parse({ ...base, campaignName: null, status: 'failed' }).kind).toBe(
      'campaign',
    );
    expect(
      timelineItemSchema.safeParse({ ...base, campaignName: null, status: 'skipped' }).success,
    ).toBe(false);
    expect(timelineItemSchema.safeParse({ ...base, campaignName: null, reason: 'x' }).success).toBe(
      false,
    );
  });

  it('defaults the query: limit 30, every kind', () => {
    expect(customerTimelineQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(customerTimelineQuerySchema.parse({ kinds: '' })).toEqual({ limit: 30 });
    expect(customerTimelineQuerySchema.parse({ limit: '7', cursor: 'abc' })).toEqual({
      limit: 7,
      cursor: 'abc',
    });
  });

  it('parses kinds into a list', () => {
    expect(customerTimelineQuerySchema.parse({ kinds: 'customer_note,merge' }).kinds).toEqual([
      'customer_note',
      'merge',
    ]);
  });

  it.each([
    ['an unknown key', { x: '1' }],
    ['limit 0', { limit: '0' }],
    ['limit 31', { limit: '31' }],
    ['limit 1.5', { limit: '1.5' }],
    ['an unknown kind', { kinds: 'foo' }],
    ['a repeated kind', { kinds: 'customer_note,customer_note' }],
    ['an empty kind', { kinds: 'customer_note,' }],
    ['kinds as an array', { kinds: ['customer_note'] }],
    ['an empty cursor', { cursor: '' }],
    ['a long cursor', { cursor: 'a'.repeat(301) }],
  ])('rejects %s', (_name, query) => {
    expect(customerTimelineQuerySchema.safeParse(query).success).toBe(false);
  });

  it('accepts a customer note item and a page', () => {
    expect(timelineItemSchema.parse(note)).toEqual(note);
    expect(customerTimelinePageSchema.parse({ items: [note], nextCursor: null }).items).toEqual([
      note,
    ]);
  });

  it.each([
    ['without author', Object.fromEntries(Object.entries(note).filter(([k]) => k !== 'author'))],
    ['with an unknown field', { ...note, extra: 1 }],
    ['with an unknown kind', { ...note, kind: 'appointment' }],
    ['with a body over 4000', { ...note, body: 'x'.repeat(4001) }],
    ['with a non-ISO at', { ...note, at: '10/11/2026' }],
  ])('rejects a customer note item %s', (_name, item) => {
    expect(timelineItemSchema.safeParse(item).success).toBe(false);
  });

  it('counts body and author name lengths in code points, as char_length does', () => {
    const emoji = '\u{1F600}';
    const wide = { ...note, author: { id, name: emoji.repeat(150) }, body: emoji.repeat(2001) };
    expect(timelineItemSchema.parse(wide)).toEqual(wide);
    expect(timelineItemSchema.safeParse({ ...note, body: emoji.repeat(4000) }).success).toBe(true);
    expect(timelineItemSchema.safeParse({ ...note, body: emoji.repeat(4001) }).success).toBe(false);
    const longName = { ...note, author: { id, name: emoji.repeat(201) } };
    expect(timelineItemSchema.safeParse(longName).success).toBe(false);
  });

  it('caps a page at 30 items', () => {
    const items = Array.from({ length: 31 }, () => note);
    expect(customerTimelinePageSchema.safeParse({ items, nextCursor: null }).success).toBe(false);
  });
});

describe('customer timeline profile items (S3-13b)', () => {
  const actor = { id, name: 'Lan' };
  const at = '2026-11-10T08:15:30.123Z';
  const assignee = {
    kind: 'assignee',
    id,
    at,
    user: actor,
    assigneeKind: 'sale',
    action: 'assigned',
    source: 'manager',
    actor: null,
  };
  const merge = { kind: 'merge', id, at, actor };
  const consent = {
    kind: 'consent',
    id,
    at,
    consentKind: 'clinical_data',
    status: 'granted',
    textVersion: 'v1',
    method: 'paper',
    recordedBy: actor,
    branch: { id, name: 'Branch B' },
  };
  const change = {
    kind: 'profile_change',
    id,
    at,
    actor,
    changes: [
      { field: 'tier', from: 'new', to: 'vip' },
      { field: 'stage', from: null, to: 'booked' },
    ],
  };
  const tag = {
    ...change,
    actor: null,
    changes: [{ field: 'tag', action: 'added', tag: { id, name: 'VIP' } }],
  };

  it.each([
    ['assignee', assignee],
    ['assignee with an actor', { ...assignee, actor, source: 'self_first_reply' }],
    ['merge', merge],
    ['consent', consent],
    ['profile_change of tier and stage', change],
    ['profile_change of a tag', tag],
  ])('accepts %s', (_name, item) => {
    expect(timelineItemSchema.parse(item)).toEqual(item);
  });

  it.each([
    ['assignee of an unknown kind', { ...assignee, assigneeKind: 'boss' }],
    ['assignee of an unknown source', { ...assignee, source: 'import' }],
    ['assignee with an extra field', { ...assignee, conversationId: id }],
    ['merge without actor', { ...merge, actor: null }],
    ['merge naming the merged customer', { ...merge, mergedCustomerId: id }],
    ['consent of an unknown status', { ...consent, status: 'pending' }],
    ['consent with a long text version', { ...consent, textVersion: 'v'.repeat(41) }],
    ['profile_change without changes', { ...change, changes: [] }],
    [
      'profile_change of an unknown tier',
      { ...change, changes: [{ field: 'tier', from: 'new', to: 'gold' }] },
    ],
    [
      'profile_change of an unknown stage',
      { ...change, changes: [{ field: 'stage', from: null, to: 'lost' }] },
    ],
    [
      'profile_change of an unknown field',
      { ...change, changes: [{ field: 'name', from: 'a', to: 'b' }] },
    ],
    [
      'profile_change of three changes',
      { ...change, changes: [...change.changes, ...tag.changes] },
    ],
    [
      'profile_change of a tag without a uuid',
      { ...tag, changes: [{ field: 'tag', action: 'added', tag: { id: 'x', name: 'VIP' } }] },
    ],
  ])('rejects %s', (_name, item) => {
    expect(timelineItemSchema.safeParse(item).success).toBe(false);
  });
});

describe('customer timeline chat items (S3-13c)', () => {
  const at = '2026-11-10T08:15:30.123Z';
  const day = {
    kind: 'conversation_day',
    id: `${id}:2026-11-10`,
    at,
    conversationId: id,
    day: '2026-11-10',
    branch: { id, name: 'Branch B' },
    messageCount: 3,
    firstAt: '2026-11-10T01:00:00.000Z',
    lastAt: at,
    preview: 'Hen em chieu nay',
  };
  const internal = {
    kind: 'internal_note',
    id,
    at,
    conversationId: id,
    author: { id, name: 'Lan' },
    body: 'Khach VIP, uu tien',
  };

  it.each([
    ['conversation_day', day],
    ['conversation_day without a preview', { ...day, preview: null }],
    ['conversation_day of one message', { ...day, messageCount: 1 }],
    ['internal_note', internal],
    ['internal_note of 2000 emoji', { ...internal, body: '\u{1F600}'.repeat(2000) }],
  ])('accepts %s', (_name, item) => {
    expect(timelineItemSchema.parse(item)).toEqual(item);
  });

  it.each([
    ['conversation_day of zero messages', { ...day, messageCount: 0 }],
    ['conversation_day of 1.5 messages', { ...day, messageCount: 1.5 }],
    ['conversation_day of a non-ISO day', { ...day, day: '10/11/2026' }],
    ['conversation_day without a branch', { ...day, branch: undefined }],
    ['conversation_day of a non-uuid conversation', { ...day, conversationId: 'x' }],
    ['conversation_day with a long preview', { ...day, preview: 'x'.repeat(221) }],
    ['conversation_day with an extra field', { ...day, text: 'x' }],
    ['internal_note with a body over 4000', { ...internal, body: 'x'.repeat(4001) }],
    ['internal_note without author', { ...internal, author: undefined }],
    ['internal_note with an extra field', { ...internal, deleted: false }],
  ])('rejects %s', (_name, item) => {
    expect(timelineItemSchema.safeParse(item).success).toBe(false);
  });
});

describe('customer timeline clinical item (S3-13d)', () => {
  const clinical = {
    kind: 'clinical',
    id,
    at: '2026-11-10T08:15:30.123Z',
    title: 'clinical_record_updated',
  };

  it('accepts a title-only clinical item', () => {
    expect(timelineItemSchema.parse(clinical)).toEqual(clinical);
  });

  it.each([
    ['another title', { ...clinical, title: 'skin note' }],
    ['without title', { ...clinical, title: undefined }],
    ['with a body', { ...clinical, body: 'x' }],
    ['with an author', { ...clinical, author: { id, name: 'Lan' } }],
    ['with a note kind', { ...clinical, noteKind: 'doctor_note' }],
    ['with a storage key', { ...clinical, storageKey: 'tenants/x/clinical/y/z.jpg' }],
  ])('rejects a clinical item %s', (_name, item) => {
    expect(timelineItemSchema.safeParse(item).success).toBe(false);
  });
});

describe('customer timeline exchange items (S33-06d)', () => {
  const at = '2026-11-10T08:15:30.123Z';
  const returned = {
    kind: 'order_return',
    id,
    at,
    itemName: 'Serum',
    quantity: 2,
    valueVnd: 0,
    handling: 'restock',
  };
  const conversion = {
    kind: 'package_conversion',
    id,
    at,
    action: 'converted',
    serviceName: 'Treatment',
    packageTitle: 'Goi cham soc',
    sessions: 1,
    valueVnd: 0,
  };

  it.each([
    ['order_return restocked', returned],
    ['order_return discarded', { ...returned, handling: 'discard' }],
    ['order_return of a service', { ...returned, handling: null }],
    ['package_conversion', conversion],
    ['package_conversion reversed', { ...conversion, action: 'reversed' }],
  ])('accepts %s', (_name, item) => {
    expect(timelineItemSchema.parse(item)).toEqual(item);
  });

  it.each([
    ['a return with a reason', { ...returned, reason: 'x' }],
    ['a return with an actor', { ...returned, actor: { id, name: 'Lan' } }],
    ['a return of zero', { ...returned, quantity: 0 }],
    ['a return of a negative value', { ...returned, valueVnd: -1 }],
    ['a conversion with a reason', { ...conversion, reason: 'x' }],
    ['a conversion with a grant id', { ...conversion, grantId: id }],
    ['a conversion of zero sessions', { ...conversion, sessions: 0 }],
    ['a conversion of an unknown action', { ...conversion, action: 'voided' }],
  ])('rejects %s', (_name, item) => {
    expect(timelineItemSchema.safeParse(item).success).toBe(false);
  });
});
