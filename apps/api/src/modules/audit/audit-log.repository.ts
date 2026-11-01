// Audit log reads (S1-23a; US-AUD-04; CLAUDE.md invariants 1, 2, 7 and 8). Runs in the caller's
// withTenant transaction (RLS on audit_logs and users); every join is tenant-matched. The window is
// a half-open range on created_at (`>= from AND < to`), so PostgreSQL scans only the monthly
// partitions that overlap it. Order: created_at desc, id desc (the primary key backwards); the
// cursor is the last row's (created_at with microseconds, id). before/after pass through
// `publicValues` as a second line of defence: audit rows are written under a closed contract
// (audit-entry.ts), and anything that is not an id, a number, a flag or a closed code is replaced by
// the marker. No cookie, token, phone or health value can leave through this route.
import { type AuditLogEntry, type AuditLogListQuery } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AUDIT_CHANGED } from './audit-entry.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-z0-9_]{0,62}$/;

/** Keeps ids, numbers, flags, closed codes and containers of those; any other string is masked. */
export function publicValues(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : AUDIT_CHANGED;
  if (typeof value === 'string')
    return UUID.test(value) || CODE.test(value) ? value : AUDIT_CHANGED;
  if (depth >= 4) return AUDIT_CHANGED;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => publicValues(v, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        CODE.test(k) ? k : AUDIT_CHANGED,
        publicValues(v, depth + 1),
      ]),
    );
  }
  return AUDIT_CHANGED;
}

const objectOrNull = (v: unknown): Record<string, unknown> | null =>
  v === null || typeof v !== 'object' || Array.isArray(v)
    ? null
    : (publicValues(v) as Record<string, unknown>);

const row = z.object({
  id: z.string(),
  at: z.string(),
  actorKind: z.string(),
  actorId: z.string().nullable(),
  actorName: z.string().nullable(),
  action: z.string(),
  objectType: z.string(),
  objectId: z.string().nullable(),
  before: z.unknown(),
  after: z.unknown(),
  ip: z.string().nullable(),
  device: z.string().nullable(),
  requestId: z.string().nullable(),
});

const CURSOR = /^([0-9T:.\-Z]{20,32})\|([0-9a-f-]{36})$/i;
const encodeCursor = (at: string, id: string) => Buffer.from(`${at}|${id}`).toString('base64url');
/** undefined: malformed (the caller answers 400). */
export function decodeCursor(cursor: string): { at: string; id: string } | undefined {
  const m = CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (m === null || Number.isNaN(Date.parse(m[1]!)) || !UUID.test(m[2]!)) return undefined;
  return { at: m[1]!, id: m[2]!.toLowerCase() };
}

export interface AuditWindow {
  from: Date;
  to: Date;
}

export async function listAuditLogs(
  tx: Tx,
  window: AuditWindow,
  query: AuditLogListQuery,
  after: { at: string; id: string } | undefined,
): Promise<{ items: AuditLogEntry[]; nextCursor: string | null }> {
  const terms = [
    sql`a.created_at >= ${window.from.toISOString()}::timestamptz`,
    sql`a.created_at < ${window.to.toISOString()}::timestamptz`,
  ];
  if (query.actorId !== undefined) terms.push(sql`a.actor_id = ${query.actorId}::uuid`);
  if (query.action !== undefined) terms.push(sql`a.action = ${query.action}`);
  if (query.objectType !== undefined) terms.push(sql`a.object_type = ${query.objectType}`);
  if (query.objectId !== undefined) terms.push(sql`a.object_id = ${query.objectId}::uuid`);
  if (after !== undefined) {
    terms.push(sql`(a.created_at, a.id) < (${after.at}::timestamptz, ${after.id}::uuid)`);
  }
  const { rows } = await tx.execute(sql`
    SELECT a.id::text AS "id",
           to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at",
           a.actor_kind AS "actorKind", a.actor_id::text AS "actorId",
           CASE WHEN a.actor_kind = 'user' THEN u.full_name END AS "actorName",
           a.action AS "action", a.object_type AS "objectType", a.object_id::text AS "objectId",
           a.before AS "before", a.after AS "after", host(a.ip) AS "ip", a.device AS "device",
           a.request_id::text AS "requestId"
      FROM audit_logs a
      LEFT JOIN users u ON u.tenant_id = a.tenant_id AND u.id = a.actor_id
     WHERE ${sql.join(terms, sql` AND `)}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT ${query.limit + 1}`);
  const page = z.array(row).parse(rows);
  const head = page.slice(0, query.limit);
  const last = head[head.length - 1];
  return {
    items: head.map((r) => ({
      id: r.id,
      createdAt: r.at,
      actor: {
        kind: r.actorKind as AuditLogEntry['actor']['kind'],
        id: r.actorId,
        name: r.actorName,
      },
      action: r.action,
      objectType: r.objectType,
      objectId: r.objectId,
      before: objectOrNull(r.before),
      after: objectOrNull(r.after),
      ip: r.ip,
      device: r.device,
      requestId: r.requestId,
    })),
    nextCursor: page.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
  };
}
