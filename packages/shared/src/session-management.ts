// Session management DTOs (S1-09a; US-TEN-06, 07; CLAUDE.md invariant 7). What GET /api/me/sessions
// and GET /api/users/:id/sessions return: the session id, a safe device label, timestamps and
// whether it is the caller's own. Strict: token hashes, refresh tokens, IPs and credential data
// are not part of the contract and never leave the server.
import { z } from 'zod';

export const SESSION_LIST_DEFAULT_LIMIT = 30;
export const SESSION_LIST_MAX_LIMIT = 100;
/** Longest device label, in code points; equals the database constant (a test checks it). */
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

/** Query of a session list, newest first: an opaque cursor (the last session id of the previous page). */
export const sessionListQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  // A query string value: digits only (no '', '0x10', '1e1', arrays), then converted and bounded.
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(SESSION_LIST_MAX_LIMIT))
    .default(SESSION_LIST_DEFAULT_LIMIT),
});
export type SessionListQuery = z.input<typeof sessionListQuerySchema>;

export const sessionListSchema = z.strictObject({
  items: z.array(sessionSummarySchema).max(SESSION_LIST_MAX_LIMIT),
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: z.uuid().nullable(),
});
export type SessionList = z.infer<typeof sessionListSchema>;

/** Outbox event type and payload version of a bulk or selected session revocation (S1-09b). */
export const SESSIONS_REVOKED_EVENT = 'user.sessions_revoked';
export const SESSIONS_REVOKED_VERSION = 1;
/** At most this many session ids travel in the event; `sessionCount` always holds the true number. */
export const SESSIONS_REVOKED_MAX_IDS = 100;
export const SESSION_REVOKE_MODES = ['all', 'selected', 'all-except-current'] as const;
export type SessionRevokeMode = (typeof SESSION_REVOKE_MODES)[number];

/** Payload of user.sessions_revoked: ids and codes only, never a token, IP or credential. */
export const sessionsRevokedEventSchema = z.strictObject({
  userId: z.uuid(),
  reason: z.enum([
    'self',
    'manager',
    'user_disabled',
    'password_changed',
    'refresh_reuse',
    'tenant_suspended',
  ]),
  mode: z.enum(SESSION_REVOKE_MODES),
  /** The session kept by all-except-current. */
  keptSessionId: z.uuid().nullable(),
  sessionIds: z.array(z.uuid()).max(SESSIONS_REVOKED_MAX_IDS),
  sessionCount: z.number().int().min(1),
});
export type SessionsRevokedEvent = z.infer<typeof sessionsRevokedEventSchema>;
