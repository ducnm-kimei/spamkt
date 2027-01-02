// In-app voice calls between a customer and a branch (S36-01; docs/plan/in-app-calling-spec.md,
// erd.md §21; Q-108, Q-110, Q-112). Shared enums, the two read shapes and the API contract (S36-02);
// no phone number anywhere.
import { z } from 'zod';
import type { ErrorCode } from './errors.ts';

/** How long a call rings before it counts as missed. */
export const CALL_RING_SECONDS = 30;
/** How long a customer waits in the queue before the call becomes a callback. */
export const CALL_WAIT_SECONDS = 300;
/** Customers waiting per branch; the next one becomes a callback at once. */
export const CALL_QUEUE_MAX = 10;
/** On-duty ends by itself this long after it was last switched on. */
export const CALL_DUTY_HOURS = 12;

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

/** Business error codes of the call endpoints. */
export const CALL_ERROR_CODES = {
  /** 503: calls are not configured, or the TURN provider gave no usable credentials. */
  CALL_UNAVAILABLE: 'CALL_UNAVAILABLE',
  /** 409: the call no longer rings (answered by someone else, cancelled, missed). */
  CALL_NOT_RINGING: 'CALL_NOT_RINGING',
  /** 409: the customer is already on a call. */
  CALL_BUSY: 'CALL_BUSY',
  /** 409: the staff member is already on a call. */
  CALL_STAFF_BUSY: 'CALL_STAFF_BUSY',
  /** 409: staff cannot call this customer in the app. */
  CALL_CUSTOMER_UNREACHABLE: 'CALL_CUSTOMER_UNREACHABLE',
  /** 429: too many calls in a short time. */
  CALL_RATE_LIMITED: 'CALL_RATE_LIMITED',
} as const satisfies Record<string, ErrorCode>;
export type CallErrorCode = (typeof CALL_ERROR_CODES)[keyof typeof CALL_ERROR_CODES];

/** What a browser needs to enter the call's room. Short-lived secrets: never log or store them. */
export const callJoinSchema = z.strictObject({
  token: z.string().min(1),
  iceServers: z.array(
    z.strictObject({
      urls: z.array(z.string()).min(1),
      username: z.string().optional(),
      credential: z.string().optional(),
    }),
  ),
});
export type CallJoin = z.infer<typeof callJoinSchema>;

export const staffCallSessionSchema = z.strictObject({
  call: staffCallSchema,
  join: callJoinSchema,
});
export type StaffCallSession = z.infer<typeof staffCallSessionSchema>;

export const customerCallSessionSchema = z.strictObject({
  call: customerCallSchema,
  join: callJoinSchema,
});
export type CustomerCallSession = z.infer<typeof customerCallSessionSchema>;

/** A call the customer just started; `join` is null only when it became a `callback` at once. */
export const startedCallSchema = z.strictObject({
  call: customerCallSchema,
  join: callJoinSchema.nullable(),
});
export type StartedCall = z.infer<typeof startedCallSchema>;

export const staffCallListSchema = z.strictObject({
  /** False when calls are not configured on this server: the UI shows nothing. */
  enabled: z.boolean(),
  calls: z.array(staffCallSchema),
  /** The caller is on duty until then; null when off duty. */
  onDutyUntil: z.iso.datetime().nullable(),
  /** Customers waiting at the branches the caller covers. */
  waiting: z.number().int().nonnegative(),
  /** Pending callbacks at those branches, oldest first, at most 50. */
  callbacks: z.array(staffCallSchema),
});
export type StaffCallList = z.infer<typeof staffCallListSchema>;
export const customerCurrentCallSchema = z.strictObject({ call: customerCallSchema.nullable() });

/** Staff switch their own duty; whose it is comes from the session, never from the body. */
export const callDutyBodySchema = z.strictObject({ onDuty: z.boolean() });
export const callDutySchema = z.strictObject({ onDutyUntil: z.iso.datetime().nullable() });
export type CallDuty = z.infer<typeof callDutySchema>;

/** Staff call the customer of a conversation. */
export const placeCallBodySchema = z.strictObject({ conversationId: z.uuid() });
/** The customer calls the branch they picked (Q-112). */
export const startCallBodySchema = z.strictObject({ branchId: z.uuid() });
