import { expect, it } from 'vitest';
import {
  bookingLinkMessageText,
  createBookingLinkBodySchema,
  publicBookingUrl,
} from './booking-link.ts';

it.each(['https://spa.example', 'https://spa.example/'])(
  'builds the public URL from %s',
  (origin) => {
    expect(publicBookingUrl(origin, 'a'.repeat(43))).toBe(
      `https://spa.example/dat-lich/${'a'.repeat(43)}`,
    );
  },
);
it('renders the fixed message without customer information', () => {
  const url = publicBookingUrl('https://spa.example', 'a'.repeat(43));
  expect(url).toMatch(/\/dat-lich\/[A-Za-z0-9_-]{43}$/);
  const text = bookingLinkMessageText('Cơ sở A', url);
  expect(text).toBe(`Cơ sở A gửi Quý khách link đặt lịch trực tuyến (hiệu lực 7 ngày): ${url}`);
  expect(text).not.toMatch(/\d{10}/);
  expect(text.length).toBeLessThanOrEqual(4000);
});
it('accepts only the external message UUID', () => {
  const body = { externalMessageId: '019a0000-0000-7000-8000-000000000001' };
  expect(createBookingLinkBodySchema.safeParse(body).success).toBe(true);
  for (const invalid of [
    {},
    { externalMessageId: 'bad' },
    { ...body, branchId: body.externalMessageId },
  ])
    expect(createBookingLinkBodySchema.safeParse(invalid).success).toBe(false);
});
