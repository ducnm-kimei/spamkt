// @vitest-environment node
import {
  channelStatusListSchema,
  conversationCountsSchema,
  conversationDetailSchema,
  conversationListSchema,
  markReadResultSchema,
  messagePageSchema,
  publicBookingViewSchema,
  publicSlotsResponseSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  BOOKING_FIXTURE_TOKEN,
  INBOX_FIXTURE_CONVERSATION_ID,
  bookingFixture,
  inboxFixture,
} from './ui-shots-fixtures.mjs';

const thread = `/api/conversations/${INBOX_FIXTURE_CONVERSATION_ID}`;
const reads = [
  ['/api/conversations?limit=30&queue=exclude', conversationListSchema],
  ['/api/conversations/counts', conversationCountsSchema],
  [thread, conversationDetailSchema],
  [`${thread}/messages?limit=30`, messagePageSchema],
  ['/api/channel-accounts/status?limit=100', channelStatusListSchema],
] as const;

describe('ui-shots inbox fixture', () => {
  it.each(reads)('returns a strict API response for GET %s', (path, schema) => {
    const result = inboxFixture(path, 'GET');
    expect(result?.status).toBe(200);
    expect(schema.parse(result?.body)).toEqual(result?.body);
  });

  it('marks the fixture conversation read with a strict API response', () => {
    const result = inboxFixture(`${thread}/read`, 'POST');
    expect(result?.status).toBe(200);
    expect(markReadResultSchema.parse(result?.body)).toMatchObject({
      conversationId: INBOX_FIXTURE_CONVERSATION_ID,
      unreadCount: 0,
    });
  });

  it('covers the list presentation states with six fake conversations', () => {
    const page = conversationListSchema.parse(inboxFixture('/api/conversations', 'GET')?.body);
    expect(page.items).toHaveLength(6);
    expect(page.items[0]?.id).toBe(INBOX_FIXTURE_CONVERSATION_ID);
    expect(page.nextCursor).toBeNull();
    expect(new Set(page.items.map((row) => row.status))).toEqual(
      new Set(['new', 'open', 'waiting', 'done']),
    );
    expect(new Set(page.items.map((row) => row.lastMessageDirection))).toEqual(
      new Set(['inbound', 'outbound']),
    );
    expect(new Set(page.items.map((row) => row.unreadCount))).toEqual(new Set([0, 2, 100]));
    expect(page.items).toContainEqual(
      expect.objectContaining({ threadType: 'group', customerId: null }),
    );
    expect(page.items).toContainEqual(expect.objectContaining({ name: null }));
    expect(page.items).toContainEqual(expect.objectContaining({ name: '0912 xxx 678' }));
    expect(page.items).toContainEqual(expect.objectContaining({ lastMessagePreview: null }));
  });

  it('covers message states across two days, including other-device and multiline text', () => {
    const page = messagePageSchema.parse(inboxFixture(`${thread}/messages`, 'GET')?.body);
    expect(page.items).toHaveLength(8);
    expect(page.nextCursor).toBeNull();
    expect(new Set(page.items.map((message) => message.sentAt.slice(0, 10))).size).toBe(2);
    for (const sendStatus of ['sent', 'queued', 'failed', 'unknown']) {
      expect(page.items).toContainEqual(
        expect.objectContaining({ direction: 'outbound', sendStatus }),
      );
    }
    expect(page.items).toContainEqual(
      expect.objectContaining({ direction: 'inbound', origin: 'customer' }),
    );
    expect(page.items).toContainEqual(expect.objectContaining({ origin: 'other_device' }));
    expect(page.items).toContainEqual(
      expect.objectContaining({ sendStatus: 'failed', sendError: 'temporary' }),
    );
    expect(page.items.some((message) => message.text?.includes('\n'))).toBe(true);
  });

  it.each([`${thread}/messages`, `${thread}/done`, '/api/messages/fake-message/retry'])(
    'rejects screenshot mutations with fixed JSON: POST %s',
    (path) => {
      const result = inboxFixture(path, 'POST');
      expect(result?.status).toBe(409);
      expect(result?.body).toEqual(expect.any(Object));
      expect(inboxFixture(path, 'POST')).toEqual(result);
    },
  );

  it.each(['/api/me', '/api/customers', `${thread}/unknown`])('does not match %s', (path) => {
    expect(inboxFixture(path, 'GET')).toBeNull();
  });

  it('is deterministic and contains no unmasked phone numbers', () => {
    const requests = [
      ...reads.map(([path]) => [path, 'GET'] as const),
      [`${thread}/read`, 'POST'],
      [`${thread}/messages`, 'POST'],
      [`${thread}/done`, 'POST'],
      ['/api/messages/fake-message/retry', 'POST'],
    ];
    const results = requests.map(([path, method]) => inboxFixture(path, method));
    expect(requests.map(([path, method]) => inboxFixture(path, method))).toEqual(results);
    expect(JSON.stringify(results)).not.toMatch(/0[1-9][0-9]{8}/);
    expect(JSON.stringify(results)).not.toMatch(/\+84[0-9]{9}/);
  });
});

describe('ui-shots booking fixture', () => {
  const viewPath = `/api/public/booking/${BOOKING_FIXTURE_TOKEN}`;
  const slotsPath = `${viewPath}/slots?service=0199f000-0000-7000-8000-00000000b101&date=2099-01-01`;

  it('returns schema-valid public booking view data', () => {
    const result = bookingFixture(viewPath, 'GET');
    expect(result?.status).toBe(200);
    expect(publicBookingViewSchema.parse(result?.body)).toEqual(result?.body);
  });

  it('returns schema-valid fixed slots', () => {
    const result = bookingFixture(slotsPath, 'GET');
    expect(result?.status).toBe(200);
    const slots = publicSlotsResponseSchema.parse(result?.body);
    expect(slots).toEqual(result?.body);
    expect(slots.slots).toHaveLength(6);
  });

  it.each([
    ['/api/public/booking/wrong-token', 'GET'],
    [viewPath, 'POST'],
    ['/api/public/booking/not-a-route', 'GET'],
  ] as const)('does not match %s %s', (path, method) => {
    expect(bookingFixture(path, method)).toBeUndefined();
  });

  it('uses masked phone data only', () => {
    const result = bookingFixture(viewPath, 'GET');
    expect(JSON.stringify(result)).not.toMatch(/\b0[1-9]\d{8}\b|\+84\d{9}\b/);
    expect(JSON.stringify(result)).toContain('09xx xxx 123');
  });
});
