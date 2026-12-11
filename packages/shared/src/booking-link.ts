import { z } from 'zod';
import { inboxMessageSchema } from './inbox.ts';

export const PUBLIC_BOOKING_WEB_PATH = '/dat-lich';
export const BOOKING_LINK_TTL_DAYS = 7;
export const BOOKING_LINK_MAX_LIVE = 3;
export const BOOKING_LINK_ERROR_CODES = {
  BOOKING_LINK_NOT_ALLOWED: 'BOOKING_LINK_NOT_ALLOWED',
  BOOKING_LINK_BRANCH_REQUIRED: 'BOOKING_LINK_BRANCH_REQUIRED',
} as const;
export const BOOKING_LINK_ERROR_MESSAGES = {
  BOOKING_LINK_NOT_ALLOWED: 'Chỉ gửi link đặt lịch trong hội thoại 1-1 với khách.',
  BOOKING_LINK_BRANCH_REQUIRED:
    'Tài khoản Zalo này dùng cho nhiều cơ sở: chọn cơ sở cho link đặt lịch.',
} as const;
/** ADR 0003 M10: branchId picks one of the account's branches; required when ≥ 2 are choosable. */
export const createBookingLinkBodySchema = z.strictObject({
  externalMessageId: z.uuid(),
  branchId: z.uuid().optional(),
});
export const bookingLinkBranchesResponseSchema = z.strictObject({
  branches: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
});
export type BookingLinkBranchesResponse = z.infer<typeof bookingLinkBranchesResponseSchema>;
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
