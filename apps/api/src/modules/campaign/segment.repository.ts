// S6-07a; migration 0067 segments grants. All calls use the service's withTenant transaction.
import type { SegmentDto } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { isUuid } from '../booking/booking-access.js';
import { encodeInboxCursor } from '../chat/inbox-cursor.js';

export type SegmentRow = SegmentDto;
type Row = SegmentRow & { cursorAt: string } & Record<string, unknown>;
const COLUMNS = sql`segments.id::text AS id, segments.branch_id::text AS "branchId", segments.name,
  segments.filter_version::int AS "filterVersion", segments.filter, segments.status, segments.version,
  to_char(segments.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(segments.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
  to_char(segments.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"`;
const strip = (row: Row): SegmentRow => ({
  id: row.id,
  branchId: row.branchId,
  name: row.name,
  filterVersion: row.filterVersion,
  filter: row.filter,
  status: row.status,
  version: row.version,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});
const rowsOf = async (tx: Tx, query: SQL) => (await tx.execute<Row>(query)).rows;

export async function listSegments(
  tx: Tx,
  scopeWhere: SQL,
  status: 'active' | 'archived',
  limit: number,
  after: { at: string; id: string } | undefined,
) {
  const cursor =
    after === undefined
      ? sql``
      : sql`AND (segments.created_at, segments.id) < (${after.at}::timestamptz, ${after.id}::uuid)`;
  const page = await rowsOf(
    tx,
    sql`SELECT ${COLUMNS} FROM segments WHERE ${scopeWhere} AND segments.status = ${status} ${cursor}
      ORDER BY segments.created_at DESC, segments.id DESC LIMIT ${limit + 1}`,
  );
  const head = page.slice(0, limit);
  const last = head.at(-1);
  return {
    items: head.map(strip),
    nextCursor:
      page.length > limit && last !== undefined ? encodeInboxCursor(last.cursorAt, last.id) : null,
  };
}

export async function findSegment(
  tx: Tx,
  scopeWhere: SQL,
  id: string,
  lock: boolean,
): Promise<SegmentRow | undefined> {
  if (!isUuid(id)) return undefined;
  const row = (
    await rowsOf(
      tx,
      sql`SELECT ${COLUMNS} FROM segments WHERE ${scopeWhere} AND segments.id = ${id}::uuid
        ${lock ? sql`FOR NO KEY UPDATE` : sql``}`,
    )
  )[0];
  return row === undefined ? undefined : strip(row);
}

export async function insertSegment(
  tx: Tx,
  userId: string,
  b: { name: string; branchId: string | null; filterVersion: number; filter: unknown },
): Promise<SegmentRow> {
  const rows = await rowsOf(
    tx,
    sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${b.branchId}::uuid, ${b.name},
        ${JSON.stringify(b.filter)}::jsonb, ${b.filterVersion}, ${userId}::uuid)
      RETURNING ${COLUMNS}`,
  );
  return strip(rows[0]!);
}

export async function updateSegment(
  tx: Tx,
  id: string,
  version: number,
  patch: {
    name: string;
    filter: unknown;
    filterVersion: number;
    status: 'active' | 'archived';
  },
): Promise<SegmentRow | undefined> {
  const rows = await rowsOf(
    tx,
    sql`UPDATE segments SET name = ${patch.name}, filter = ${JSON.stringify(patch.filter)}::jsonb,
      filter_version = ${patch.filterVersion}, status = ${patch.status}, version = version + 1,
      updated_at = now(),
      archived_at = ${
        patch.status === 'archived'
          ? sql`CASE WHEN status = 'archived' THEN archived_at ELSE now() END`
          : sql`NULL`
      }
      WHERE id = ${id}::uuid AND version = ${version} RETURNING ${COLUMNS}`,
  );
  return rows[0] === undefined ? undefined : strip(rows[0]);
}

export async function segmentInUse(tx: Tx, id: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM campaigns WHERE segment_id = ${id}::uuid
    AND status IN ('scheduled', 'running') LIMIT 1`);
  return rows.length > 0;
}

export async function branchActive(tx: Tx, branchId: string): Promise<boolean> {
  if (!isUuid(branchId)) return false;
  const { rows } = await tx.execute(
    sql`SELECT 1 FROM branches WHERE id = ${branchId}::uuid AND status = 'active'`,
  );
  return rows.length > 0;
}

export function isNameTaken(error: unknown): boolean {
  let e = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth++) {
    const x = e as Record<string, unknown>;
    if (x.code === '23505' && x.constraint === 'segments_active_name_key') return true;
    e = x.cause;
  }
  return false;
}
