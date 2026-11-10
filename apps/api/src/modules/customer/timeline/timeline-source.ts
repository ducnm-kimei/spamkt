// S3-13a; US-CUS-07; brainstorm §3.5; CLAUDE.md invariants 2, 7. The timeline core, pure and
// typed: the cursor, the merge of the per-kind sources, the keyset predicate each source applies.
// No database access and no source import here: sources live in *.source.ts files, listed only
// in sources.ts (the one class below is the OpenAPI of the shared actor shape). Global order:
// (at desc, kind desc, id desc), strings compared by bytes (COLLATE "C").
import { ApiProperty } from '@nestjs/swagger';
import {
  type EffectivePermissions,
  TIMELINE_KINDS,
  type TimelineActor,
  type TimelineItem,
  type TimelineKind,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import type { CustomerAccess } from '../customer-scope.js';

export interface TimelineCursor {
  /** Microsecond UTC instant, `YYYY-MM-DDTHH:MM:SS.ffffffZ`. */
  at: string;
  kind: TimelineKind;
  id: string;
}

const CURSOR = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z\|([a-z_]+)\|([^|]+)$/;
const ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?::(\d{4}-\d{2}-\d{2}))?$/;

/** A real calendar instant (a round trip through Date) of year 2000 or later. */
const realInstant = (iso: string) =>
  !Number.isNaN(Date.parse(iso)) &&
  new Date(iso).toISOString() === iso &&
  new Date(iso).getUTCFullYear() >= 2000;
const isKind = (kind: string): kind is TimelineKind =>
  (TIMELINE_KINDS as readonly string[]).includes(kind);

export const encodeTimelineCursor = (c: TimelineCursor): string =>
  Buffer.from(`${c.at}|${c.kind}|${c.id}`).toString('base64url');

/** undefined: malformed, not a real instant, an unknown kind or a malformed id (400). */
export function decodeTimelineCursor(cursor: string): TimelineCursor | undefined {
  const m = CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (m === null) return undefined;
  const at = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`;
  const kind = m[8]!;
  const id = m[9]!.toLowerCase();
  const idMatch = ID.exec(id);
  if (!realInstant(`${at.slice(0, 23)}Z`) || !isKind(kind) || idMatch === null) return undefined;
  const day = idMatch[1];
  if (day !== undefined && !realInstant(`${day}T00:00:00.000Z`)) return undefined;
  return { at, kind, id };
}

/** `item` as answered: `item.at` = itemAt(`at`), `item.id` = `id`. */
export interface TimelineEntry {
  at: string; // microsecond UTC instant, the cursor key
  kind: TimelineKind;
  id: string;
  item: TimelineItem;
}

/** The answered `at`: the microsecond instant cut to milliseconds. */
export const itemAt = (at: string) => `${at.slice(0, 23)}Z`;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Ascending by (at, kind, id), by bytes; the timeline is the reverse. */
export const compareEntries = (a: TimelineEntry, b: TimelineEntry) =>
  cmp(a.at, b.at) || cmp(a.kind, b.kind) || cmp(a.id, b.id);

/** Newest first, cut at `limit`; `next` is the key of the last entry kept when more remain. */
export function mergeTimeline(
  lists: readonly (readonly TimelineEntry[])[],
  limit: number,
): { entries: TimelineEntry[]; next: TimelineCursor | null } {
  const all = lists.flat().sort((a, b) => compareEntries(b, a));
  const last = all.length > limit ? all[limit - 1] : undefined;
  const next = last === undefined ? null : { at: last.at, kind: last.kind, id: last.id };
  return { entries: all.slice(0, limit), next };
}

/** Entries of `kind` strictly after the cursor in the global order (`at`: a timestamptz
 * expression, `id`: its text id expression). */
export function olderThan(
  cursor: TimelineCursor | undefined,
  kind: TimelineKind,
  at: SQL,
  id: SQL,
): SQL {
  if (cursor === undefined) return sql`true`;
  if (kind < cursor.kind) return sql`${at} <= ${cursor.at}::timestamptz`;
  if (kind > cursor.kind) return sql`${at} < ${cursor.at}::timestamptz`;
  return sql`(${at} < ${cursor.at}::timestamptz OR (${at} = ${cursor.at}::timestamptz AND ${id} COLLATE "C" < ${cursor.id} COLLATE "C"))`;
}

export interface TimelineContext {
  tx: Tx; // the core's withTenant transaction (spa_app, RLS): sources never open one
  userId: string;
  effective: EffectivePermissions;
  customer: CustomerAccess;
  keptId: string; // a merged id already followed one step, in customer.view scope
  lineage: SQL; // customerLineage(keptId): uuid[] of kept and every customer merged into it
  limit: number; // rows to return at most: the page size + 1
  cursorAt: string | undefined; // microseconds, for a source's own upper bound (optimization)
  olderThan(at: SQL, id: SQL): SQL; // the keyset predicate bound to the cursor and this kind
}

/** visible is the coarse permission gate (never queried when false); fetch applies the row scope
 * itself; returns at most ctx.limit entries strictly older than the cursor, newest first, every
 * display string already masked. */
export interface TimelineSource {
  readonly kind: TimelineKind;
  visible(effective: EffectivePermissions): boolean;
  fetch(ctx: TimelineContext): Promise<TimelineEntry[]>;
}

/** The sources to query: the requested kinds (all when absent) the caller may see. */
export const selectSources = (
  sources: readonly TimelineSource[],
  effective: EffectivePermissions,
  kinds?: readonly TimelineKind[],
) => sources.filter((s) => (kinds === undefined || kinds.includes(s.kind)) && s.visible(effective));

export const TIMELINE_SOURCES_TOKEN = Symbol('TIMELINE_SOURCES');

/** OpenAPI of timelineActorSchema, shared by the item DTOs of every source. */
export class TimelineActorDto implements TimelineActor {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ maxLength: 200, description: 'Phones always masked.' }) name!: string;
}
