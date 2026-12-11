// US-CMP-18, -20, -22, -23; Q-61..Q-64: pure eligibility and attribution rules; UTC ms.
import { localDateTimeToUtcMs, parseHm, utcMsToLocal } from './booking-time.ts';
import { DAY_MS, HOUR_MS } from './campaign-rules.ts';
import { matchesOptOutKeyword } from './opt-out-keyword.ts';

export const REPLY_ATTRIBUTION_WINDOW_MS = 72 * HOUR_MS;
export const BOOKING_ATTRIBUTION_WINDOW_MS = 7 * DAY_MS;
export const NEW_CUSTOMER_SOURCES = ['zalo', 'booking', 'manual'] as const;

export function isReactivationEligible(input: {
  now: number;
  inactiveDays: number;
  // The caller supplies the whole customer merge chain across all branches.
  appointments: readonly { status: string; startsAt: number; completedAt: number | null }[];
}): boolean {
  const { now, inactiveDays } = input;
  if (!Number.isFinite(now)) throw new RangeError('now must be finite');
  if (!Number.isInteger(inactiveDays) || inactiveDays < 30 || inactiveDays > 365) {
    throw new RangeError('inactiveDays must be an integer from 30 to 365');
  }

  let lastCompletedAt: number | null = null;
  for (const appointment of input.appointments) {
    // Q-61: Proposed, checked-in or in-progress appointments always block, regardless of startsAt.
    if (
      appointment.status === 'proposed' ||
      appointment.status === 'checked_in' ||
      appointment.status === 'in_progress'
    ) {
      return false;
    }
    if (
      (appointment.status === 'pending' || appointment.status === 'confirmed') &&
      appointment.startsAt >= now
    ) {
      return false;
    }
    if (appointment.status === 'completed') {
      if (appointment.completedAt === null) return false;
      lastCompletedAt =
        lastCompletedAt === null
          ? appointment.completedAt
          : Math.max(lastCompletedAt, appointment.completedAt);
    }
  }
  return lastCompletedAt !== null && now - lastCompletedAt >= inactiveDays * DAY_MS;
}

export function planBirthday(input: {
  birthDate: string | null;
  now: number;
  windowStart: string;
  windowEnd: string;
}): { year: number; anchorAt: number } | null {
  if (
    input.birthDate === null ||
    !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(input.birthDate)
  ) {
    return null;
  }
  const start = parseHm(input.windowStart);
  const end = parseHm(input.windowEnd);
  if (start >= end) return null;

  const local = utcMsToLocal(input.now);
  if (local.minutes >= end) return null;
  const year = Number(local.date.slice(0, 4));
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  let monthDay = input.birthDate.slice(5);
  if (monthDay === '02-29' && !leapYear) monthDay = '02-28';
  if (local.date.slice(5) !== monthDay) return null;

  return { year, anchorAt: localDateTimeToUtcMs(local.date, start) };
}

/** The caller separately checks that the customer was created while the campaign was running. */
export function isNewCustomerEligible(input: {
  source: string;
  merged: boolean;
  provisional: boolean;
  hasCampaignConversation: boolean;
}): boolean {
  return (
    (NEW_CUSTOMER_SOURCES as readonly string[]).includes(input.source) &&
    !input.merged &&
    !input.provisional &&
    input.hasCampaignConversation
  );
}

export function attributeReply(input: {
  conversationId: string;
  receivedAt: number;
  text: string | null; // Null means a non-text reply, such as a sticker or image.
  // Candidates span all campaigns.
  recipients: readonly {
    recipientId: string;
    conversationId: string | null;
    status: string;
    sentAt: number | null;
  }[];
}): string | null {
  if (!Number.isFinite(input.receivedAt)) throw new RangeError('receivedAt must be finite');
  if (input.text !== null && matchesOptOutKeyword(input.text)) return null;

  let latest: { recipientId: string; sentAt: number } | null = null;
  for (const recipient of input.recipients) {
    const { recipientId, sentAt } = recipient;
    if (
      recipient.conversationId !== input.conversationId ||
      recipient.status !== 'sent' ||
      sentAt === null ||
      !(sentAt < input.receivedAt)
    ) {
      continue;
    }
    if (
      latest === null ||
      sentAt > latest.sentAt ||
      (sentAt === latest.sentAt && recipientId > latest.recipientId)
    ) {
      latest = { recipientId, sentAt };
    }
  }
  return latest !== null && input.receivedAt - latest.sentAt <= REPLY_ATTRIBUTION_WINDOW_MS
    ? latest.recipientId
    : null;
}

export function isCampaignBooking(input: {
  campaignId: string;
  linkCampaignId: string | null;
  appointmentCreatedAt: number;
  messageSentAt: number | null;
}): boolean {
  if (input.linkCampaignId !== input.campaignId || input.messageSentAt === null) return false;
  const elapsed = input.appointmentCreatedAt - input.messageSentAt;
  return elapsed >= 0 && elapsed <= BOOKING_ATTRIBUTION_WINDOW_MS;
}
