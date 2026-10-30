// HTTP contracts shared by apps/api (response shape, later Swagger DTOs) and apps/web (parsing).
import { z } from 'zod';
import { errorCodeSchema } from './errors.ts';
import { loginOtpModeSchema } from './otp.ts';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Response header carrying the request id that apps/api logs (also in a problem's `requestId`). */
export const REQUEST_ID_HEADER = 'X-Request-Id';

/** apps/api never sends a longer `detail` (it drops it instead). */
export const PROBLEM_DETAIL_MAX = 500;

// RFC 9457 problem as apps/api's toProblem builds it: `type` is always about:blank (the `code`
// identifies the error), `instance` is the route pattern (never raw ids), `requestId` correlates
// with the server log (empty when the request-id middleware did not run, e.g. a failure before it).
// `detail` is only present on a 4xx with a business code.
export const problemSchema = z.object({
  type: z.literal('about:blank'),
  title: z.string().min(1),
  status: z.int().min(400).max(599),
  code: errorCodeSchema,
  instance: z.string().startsWith('/'),
  requestId: z.string(),
  detail: z.string().max(PROBLEM_DETAIL_MAX).optional(),
});
export type Problem = z.infer<typeof problemSchema>;

// Cursor pagination (definition-of-done §4). The cursor is opaque to clients: only the endpoint that
// issued it reads it, and its encoding is that endpoint's choice. The page size is always bounded.
export const PAGE_LIMIT_DEFAULT = 30;
export const PAGE_LIMIT_MAX = 100;
export const CURSOR_MAX_LENGTH = 512;

export const cursorSchema = z.string().min(1).max(CURSOR_MAX_LENGTH);

/** 1..PAGE_LIMIT_MAX, as a number or a plain decimal query-string value ("25", not "2.5e1"). */
export const pageLimitSchema = z
  .union([
    z.int(),
    z
      .string()
      .regex(/^[1-9][0-9]{0,2}$/)
      .transform(Number),
  ])
  .pipe(z.int().min(1).max(PAGE_LIMIT_MAX));

/** List query: `?cursor=` (absent on the first page) and `?limit=` (default PAGE_LIMIT_DEFAULT). */
export const cursorQuerySchema = z.object({
  cursor: cursorSchema.optional(),
  limit: pageLimitSchema.default(PAGE_LIMIT_DEFAULT),
});
export type CursorQuery = z.infer<typeof cursorQuerySchema>;

/** One page of a list. `nextCursor` is null on the last page. */
export function pageSchema<Item extends z.ZodType>(item: Item) {
  return z.object({ items: z.array(item), nextCursor: cursorSchema.nullable() });
}
/** A page of `Item` (the item schema's output type), as `pageSchema` parses it. */
export type Page<Item> = z.infer<ReturnType<typeof pageSchema<z.ZodType<Item>>>>;

// GET /api/tenant and GET /api/tenant/subscription (S1-12a). Strict: nothing else leaves the server.
// `settings` lists the known keys only (unknown or future keys are never echoed); an invalid stored
// loginOtp is the effective mode (fail closed). `defaultHostname` is derived (slug + root domain), null
// when no root domain is configured.
export const tenantProfileResponseSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  slug: z.string().min(3),
  defaultHostname: z.string().min(1).nullable(),
  settings: z.strictObject({ loginOtp: loginOtpModeSchema }),
});
export type TenantProfileResponse = z.infer<typeof tenantProfileResponseSchema>;

/** Current plan and effective quotas of the tenant; usage may exceed a quota, an inactive plan stays. */
export const tenantSubscriptionResponseSchema = z.strictObject({
  plan: z.strictObject({
    code: z.string().min(1),
    name: z.string().min(1),
    active: z.boolean(),
    features: z.array(z.string()),
  }),
  branchQuota: z.int().positive(),
  userQuota: z.int().positive(),
  // Counted live (non-archived branches, non-disabled users) until S1-12d/S1-13 maintain the counters.
  usedBranches: z.int().nonnegative(),
  usedUsers: z.int().nonnegative(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().nullable(),
});
export type TenantSubscriptionResponse = z.infer<typeof tenantSubscriptionResponseSchema>;
