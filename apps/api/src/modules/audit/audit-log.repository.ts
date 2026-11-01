// Audit log reads (S1-23a; US-AUD-04; CLAUDE.md invariants 1, 2, 7 and 8). Runs in the caller's
// withTenant transaction (RLS on audit_logs and users); every join is tenant-matched. The window is
// a half-open range on created_at (`>= from AND < to`), so PostgreSQL scans only the monthly
// partitions that overlap it. Order: created_at desc, id desc (the primary key backwards); the
// cursor is the last row's (created_at with microseconds, id). before/after pass through
// `publicValues` as a second line of defence: audit rows are written under a closed contract
// (audit-entry.ts), and anything that is not an id, a number, a flag or a closed code is replaced by
// the marker. No cookie, token, phone or health value can leave through this route.
import {
  type AuditLogEntry,
  type AuditLogListQuery,
  PERMISSION_SCOPES,
  PERMISSIONS,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AUDIT_CHANGED } from './audit-entry.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-z0-9_]{0,62}$/;
/** Field names of the audit contract: snake_case or camelCase (nameChanged, sendWindowStart). */
const FIELD = /^[a-z][A-Za-z0-9_]{0,62}$/;

const PERMISSION_KEYS: ReadonlySet<string> = new Set(PERMISSIONS);
const SCOPES: ReadonlySet<string> = new Set(PERMISSION_SCOPES);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Values that are public only at a known key: a catalogue permission, a scope, a clock time. */
function keyedValue(key: string, value: string): string | undefined {
  if (key === 'permission') return PERMISSION_KEYS.has(value) ? value : AUDIT_CHANGED;
  if (key === 'scope') return SCOPES.has(value) ? value : AUDIT_CHANGED;
  if (key === 'sendWindowStart' || key === 'sendWindowEnd') {
    return HHMM.test(value) ? value : AUDIT_CHANGED;
  }
  return undefined;
}

/** Keeps ids, numbers, flags, closed codes and containers of those; any other string is masked.
 * `permission`, `scope` and `sendWindow*` keep their value only when it is exactly valid there. */
export function publicValues(value: unknown, depth = 0, key?: string): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : AUDIT_CHANGED;
  if (typeof value === 'string') {
    const keyed = key === undefined ? undefined : keyedValue(key, value);
    if (keyed !== undefined) return keyed;
    return UUID.test(value) || CODE.test(value) ? value : AUDIT_CHANGED;
  }
  if (depth >= 4) return AUDIT_CHANGED;
  // Array items inherit the key of the array (a list of grants has no key of its own).
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => publicValues(v, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        FIELD.test(k) ? k : AUDIT_CHANGED,
        publicValues(v, depth + 1, k),
      ]),
    );
  }
  return AUDIT_CHANGED;
}

const objectOrNull = (v: unknown): Record<string, unknown> | null =>
  v === null || typeof v !== 'object' || Array.isArray(v)
    ? null
    : (publicValues(v) as Record<string, unknown>);

const ACTOR_KINDS = ['user', 'system', 'gateway', 'anonymous', 'platform'] as const;
const DOTTED = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
/** Actors whose network context is internal or the vendor's: never shown to a tenant admin. */
const HIDDEN_CONTEXT = new Set(['platform', 'system', 'gateway']);

/** One stored row as the API shows it: a strange value is normalized or masked, never thrown on. */
export function toEntry(r: z.infer<typeof auditRow>): AuditLogEntry {
  const known = (ACTOR_KINDS as readonly string[]).includes(r.actorKind);
  const hidden = HIDDEN_CONTEXT.has(r.actorKind) || !known;
  const id = (v: string | null) => (v !== null && UUID.test(v) ? v : null);
  return {
    id: r.id,
    createdAt: r.at,
    actor: {
      kind: known ? (r.actorKind as AuditLogEntry['actor']['kind']) : 'system',
      id: id(r.actorId),
      name: r.actorName === null ? null : r.actorName.slice(0, 200),
    },
    action: DOTTED.test(r.action) && r.action.length <= 80 ? r.action : AUDIT_CHANGED,
    objectType: CODE.test(r.objectType) ? r.objectType : AUDIT_CHANGED,
    objectId: id(r.objectId),
    before: objectOrNull(r.before),
    after: objectOrNull(r.after),
    ip: hidden ? null : r.ip,
    device: hidden ? null : r.device,
    requestId: id(r.requestId),
  };
}

export const auditRow = z.object({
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
  const page = z.array(auditRow).parse(rows);
  const head = page.slice(0, query.limit);
  const last = head[head.length - 1];
  return {
    items: head.map(toEntry),
    nextCursor: page.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
  };
}
