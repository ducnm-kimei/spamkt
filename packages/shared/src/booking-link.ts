import { z } from 'zod';
import { inboxMessageSchema } from './inbox.ts';

export const PUBLIC_BOOKING_WEB_PATH = '/dat-lich';
export const BOOKING_LINK_TTL_DAYS = 7;
export const BOOKING_LINK_MAX_LIVE = 3;
export const BOOKING_LINK_ERROR_CODES = {
  BOOKING_LINK_NOT_ALLOWED: 'BOOKING_LINK_NOT_ALLOWED',
} as const;
export const BOOKING_LINK_ERROR_MESSAGES = {
  BOOKING_LINK_NOT_ALLOWED: 'Chỉ gửi link đặt lịch trong hội thoại 1-1 với khách.',
} as const;
export const createBookingLinkBodySchema = z.strictObject({ externalMessageId: z.uuid() });
export const bookingLinkResponseSchema = z.strictObject({
  link: z.strictObject({ id: z.uuid(), expiresAt: z.iso.datetime() }),
  message: inboxMessageSchema,
  replayed: z.boolean(),
});
export function publicBookingUrl(origin: string, token: string): string {
  return `${new URL(origin).origin}${PUBLIC_BOOKING_WEB_PATH}/${token}`;
}
export function bookingLinkMessageText(branchName: string, url: string): string {
  return `${branchName} gửi Quý khách link đặt lịch trực tuyến (hiệu lực 7 ngày): ${url}`;
}
