// Session management DTOs (S1-09a; US-TEN-06, 07; CLAUDE.md invariant 7). What GET /api/me/sessions
// and GET /api/users/:id/sessions return: the session id, a safe device label, timestamps and
// whether it is the caller's own. Strict: token hashes, refresh tokens, IPs and credential data
// are not part of the contract and never leave the server.
import { z } from 'zod';

export const SESSION_LIST_DEFAULT_LIMIT = 30;
export const SESSION_LIST_MAX_LIMIT = 100;
/** Longest device label returned (the stored label is already derived, 1..80 characters). */
export const SESSION_DEVICE_LABEL_MAX = 80;

const timestamp = z.iso.datetime();

export const sessionSummarySchema = z.strictObject({
  id: z.uuid(),
  deviceLabel: z.string().min(1).max(SESSION_DEVICE_LABEL_MAX).nullable(),
  createdAt: timestamp,
  lastSeenAt: timestamp,
  idleExpiresAt: timestamp,
  expiresAt: timestamp,
  isCurrent: z.boolean(),
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

/** Query of a session list: an opaque cursor (the last session id of the previous page). */
export const sessionListQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(SESSION_LIST_MAX_LIMIT)
    .default(SESSION_LIST_DEFAULT_LIMIT),
});
export type SessionListQuery = z.input<typeof sessionListQuerySchema>;

export const sessionListSchema = z.strictObject({
  items: z.array(sessionSummarySchema).max(SESSION_LIST_MAX_LIMIT),
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: z.uuid().nullable(),
});
export type SessionList = z.infer<typeof sessionListSchema>;
