// In-app voice calls between a customer and a branch (S36-01; docs/plan/in-app-calling-spec.md,
// erd.md §21; Q-108, Q-110, Q-112). Shared enums and the two read shapes; no phone number anywhere.
import { z } from 'zod';

/** How long a call rings before it counts as missed. */
export const CALL_RING_SECONDS = 30;

/** `inbound`: the customer calls the branch; `outbound`: staff call the customer. */
export const CALL_DIRECTIONS = ['inbound', 'outbound'] as const;
export type CallDirection = (typeof CALL_DIRECTIONS)[number];

export const CALL_STATUSES = [
  'waiting',
  'ringing',
  'active',
  'ended',
  'missed',
  'rejected',
  'cancelled',
  'callback',
] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

/** A call still in progress; a customer has at most one (calls_customer_open_key). */
export const CALL_OPEN_STATUSES = ['waiting', 'ringing', 'active'] as const;

/** What the customer app sees: never which staff member is on the call. */
export const customerCallSchema = z.strictObject({
  id: z.uuid(),
  branchId: z.uuid(),
  direction: z.enum(CALL_DIRECTIONS),
  status: z.enum(CALL_STATUSES),
  createdAt: z.iso.datetime(),
  answeredAt: z.iso.datetime().nullable(),
});
export type CustomerCall = z.infer<typeof customerCallSchema>;

/**
 * What staff with `call.answer` on the branch see. `customerId` and `customerCode` are null when the
 * customer is outside the reader's `customer.view`; `customerName` arrives already masked (a name may
 * contain a phone number). Never a phone number.
 */
export const staffCallSchema = z.strictObject({
  ...customerCallSchema.shape,
  staffUserId: z.uuid().nullable(),
  customerId: z.uuid().nullable(),
  customerName: z.string().nullable(),
  customerCode: z.string().nullable(),
});
export type StaffCall = z.infer<typeof staffCallSchema>;
