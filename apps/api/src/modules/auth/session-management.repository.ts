// Safe session queries for session management (S1-09a; US-TEN-06, 07; CLAUDE.md invariants 1, 7).
// Read-only, inside the caller's withTenant transaction (RLS on). They return the shared DTO
// (SessionSummary) only: the projection selects no token hash, refresh token or IP. Callers
// authorize first (PermissionGuard; account-access.repository.ts for another user's sessions).
//
// A session is listed or shown only if it is LIVE (SESSION_USABLE, the one liveness rule, database
// clock) and belongs to `userId` in this tenant: detail binds user id AND session id, so a session
// of another user or tenant reads as missing. Lists are keyset-paged by id DESC (UUID v7: newest first), cursor = last id of the previous page, default 30, at most 100 per page.
import {
  API_ERROR_CODES,
  type SessionList,
  type SessionListQuery,
  type SessionSummary,
  sessionListQuerySchema,
} from '@spamkt/shared';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { SESSION_DEVICE_LABEL_MAX, userSessions } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { SESSION_USABLE } from './sessions.repository.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;

const PROJECTION = {
  id: userSessions.id,
  deviceLabel: userSessions.deviceLabel,
  createdAt: userSessions.createdAt,
  lastSeenAt: userSessions.lastSeenAt,
  idleExpiresAt: userSessions.idleExpiresAt,
  expiresAt: userSessions.expiresAt,
};

/** A label fit to show: control characters removed, trimmed, capped; null when nothing is left. */
function safeLabel(label: string | null): string | null {
  // eslint-disable-next-line no-control-regex
  const clean = (label ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  // Cut by code points like login.service deviceLabelOf, trimmed again after the cut.
  const cut = [...clean].slice(0, SESSION_DEVICE_LABEL_MAX).join('').trim();
  return cut === '' ? null : cut;
}

type SessionRow = {
  id: string;
  deviceLabel: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  expiresAt: Date;
};

function toSummary(r: SessionRow, current?: string): SessionSummary {
  return {
    id: r.id,
    deviceLabel: safeLabel(r.deviceLabel),
    createdAt: r.createdAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    idleExpiresAt: r.idleExpiresAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    isCurrent: r.id === current,
  };
}

const ownedBy = (userId: string) =>
  and(eq(userSessions.tenantId, TENANT), eq(userSessions.userId, userId), SESSION_USABLE);

/**
 * The live sessions of `userId`, one page. `query` is checked here (cursor a UUID, limit 1..100,
 * default 30; anything else: 400 INVALID_SESSION_CURSOR). `currentSessionId` marks isCurrent.
 */
export async function listLiveSessions(
  tx: Tx,
  userId: string,
  query: SessionListQuery = {},
  currentSessionId?: string,
): Promise<SessionList> {
  const parsed = sessionListQuerySchema.safeParse(query);
  if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
  const { cursor, limit } = parsed.data;
  if (!z.uuid().safeParse(userId).success) return { items: [], nextCursor: null };
  const rows = await tx
    .select(PROJECTION)
    .from(userSessions)
    .where(and(ownedBy(userId), cursor === undefined ? undefined : lt(userSessions.id, cursor)))
    .orderBy(desc(userSessions.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => toSummary(row, currentSessionId)),
    nextCursor: rows.length > limit ? page[limit - 1]!.id : null,
  };
}

/** One live session of `userId` by id, or undefined (missing, not live, another user's or tenant's). */
export async function getLiveSession(
  tx: Tx,
  userId: string,
  sessionId: string,
  currentSessionId?: string,
): Promise<SessionSummary | undefined> {
  // Not a uuid (or not one Postgres would read): no such session, never a driver error.
  if (!z.uuid().safeParse(userId).success || !z.uuid().safeParse(sessionId).success) {
    return undefined;
  }
  const [row] = await tx
    .select(PROJECTION)
    .from(userSessions)
    .where(and(ownedBy(userId), eq(userSessions.id, sessionId)))
    .limit(1);
  return row === undefined ? undefined : toSummary(row, currentSessionId);
}
