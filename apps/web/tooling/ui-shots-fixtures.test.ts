// @vitest-environment node
import {
  channelStatusListSchema,
  conversationCountsSchema,
  conversationDetailSchema,
  conversationListSchema,
  markReadResultSchema,
  messagePageSchema,
  publicBookingRequestResponseSchema,
  publicBookingViewSchema,
  publicHoldResponseSchema,
  publicSlotsResponseSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  BOOKING_FIXTURE_TOKEN,
  BOOKING_PROPOSAL_FIXTURE_TOKEN,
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
  const proposalPath = `/api/public/booking/${BOOKING_PROPOSAL_FIXTURE_TOKEN}`;
  const slotsPath = `${viewPath}/slots?service=0199f000-0000-7000-8000-00000000b101&date=2099-01-01`;
  const now = Date.parse('2026-11-20T08:00:00.000Z');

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

  it('returns a schema-valid proposal for a separate stable token', () => {
    expect(BOOKING_PROPOSAL_FIXTURE_TOKEN).toMatch(/^[B]{43}$/);
    const result = bookingFixture(proposalPath, 'GET');
    expect(result?.status).toBe(200);
    const view = publicBookingViewSchema.parse(result?.body);
    expect(view.kind).toBe('proposal');
    if (view.kind !== 'proposal') throw new Error('Expected proposal fixture');
    expect(view).toMatchObject({
      tenant: { name: 'Spa Hoa Sen' },
      branch: { name: 'Cơ sở Quận 1' },
      service: { name: 'Chăm sóc da cơ bản', durationMinutes: 60 },
      originalStartsAt: '2099-01-01T07:00:00.000Z',
      proposedStartsAt: '2099-01-01T09:00:00.000Z',
      confirmBefore: '2099-12-31T23:59:59.000Z',
    });
    expect(Date.parse(view.proposedStartsAt)).toBeGreaterThan(Date.parse(view.originalStartsAt));
  });

  it('holds the first slot for exactly fifteen minutes from the supplied clock', () => {
    const result = bookingFixture(`${viewPath}/hold`, 'POST', now);
    expect(result?.status).toBe(200);
    const hold = publicHoldResponseSchema.parse(result?.body);
    const firstSlot = publicSlotsResponseSchema.parse(bookingFixture(slotsPath, 'GET')?.body)
      .slots[0];
    expect({ startsAt: hold.startsAt, endsAt: hold.endsAt }).toEqual(firstSlot);
    expect(Date.parse(hold.expiresAt) - now).toBe(15 * 60_000);
  });

  it('returns a schema-valid pending request for the first slot', () => {
    const result = bookingFixture(`${viewPath}/requests`, 'POST');
    expect(result?.status).toBe(200);
    expect(publicBookingRequestResponseSchema.parse(result?.body)).toEqual({
      status: 'pending',
      startsAt: '2099-01-01T08:00:00.000Z',
      serviceName: 'Chăm sóc da cơ bản',
    });
  });

  it.each([
    ['/api/public/booking/wrong-token', 'GET'],
    [viewPath, 'POST'],
    ['/api/public/booking/not-a-route', 'GET'],
    ['/api/public/booking/wrong/hold', 'POST'],
    ['/api/public/booking/wrong/requests', 'POST'],
    [`${proposalPath}/slots`, 'GET'],
    [`${proposalPath}/hold`, 'POST'],
    [`${proposalPath}/requests`, 'POST'],
    [`${proposalPath}/proposal/confirm`, 'POST'],
    [proposalPath, 'POST'],
    [`${viewPath}/hold`, 'GET'],
    [`${viewPath}/requests`, 'GET'],
  ] as const)('does not match %s %s', (path, method) => {
    expect(bookingFixture(path, method)).toBeUndefined();
  });

  it('uses masked phone data only', () => {
    const results = [
      bookingFixture(viewPath, 'GET'),
      bookingFixture(slotsPath, 'GET'),
      bookingFixture(proposalPath, 'GET'),
      bookingFixture(`${viewPath}/hold`, 'POST', now),
      bookingFixture(`${viewPath}/requests`, 'POST'),
    ];
    expect(JSON.stringify(results)).not.toMatch(/0[1-9]\d{8}|\+84\d{9}/);
    expect(JSON.stringify(results[0])).toContain('09xx xxx 123');
  });
});
