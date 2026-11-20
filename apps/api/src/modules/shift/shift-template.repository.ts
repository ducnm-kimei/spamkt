// S5-05a; migration 0061 column grants; all calls use the service's withTenant transaction.
import { SHIFT_ERROR_CODES, type ShiftTemplateSegment } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { isUuid } from '../booking/booking-access.js';
import { isOverlap, listHours } from '../booking/branch-settings.repository.js';

export type TemplateRow = {
  id: string;
  branchId: string;
  name: string;
  status: 'active' | 'archived';
  version: number;
  segments: ShiftTemplateSegment[];
};
type Metadata = Omit<TemplateRow, 'segments'>;
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
const COLUMNS = sql`t.id::text AS id, t.branch_id::text AS "branchId", t.name, t.status, t.version`;
const SEGMENTS = sql`coalesce((SELECT jsonb_agg(jsonb_build_object(
  'startsLocal', to_char(s.starts_local, 'HH24:MI'), 'endsLocal', to_char(s.ends_local, 'HH24:MI')) ORDER BY s.position)
  FROM shift_template_segments s WHERE s.tenant_id = t.tenant_id AND s.template_id = t.id
    AND s.branch_id = t.branch_id), '[]'::jsonb) AS segments`;

export const openingHoursOf = listHours;
/** Serialize creates and suggestion seeding on this branch, including its first template. */
export const lockBranchTemplates = (tx: Tx, branchId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(
  hashtextextended('shift-templates:' || current_setting('app.tenant_id') || ':' || ${branchId}::uuid::text, 0))`);
export const listTemplates = (tx: Tx, branchId: string) =>
  rowsOf<TemplateRow>(
    tx,
    sql`SELECT ${COLUMNS}, ${SEGMENTS} FROM shift_templates t WHERE t.branch_id = ${branchId}::uuid ORDER BY lower(t.name), t.id`,
  );
export const hasAnyTemplate = async (tx: Tx, branchId: string) =>
  (await rowsOf(tx, sql`SELECT 1 FROM shift_templates WHERE branch_id = ${branchId}::uuid LIMIT 1`))
    .length > 0;

export async function findTemplate(
  tx: Tx,
  branchId: string,
  id: string,
  lock: boolean,
): Promise<TemplateRow | undefined> {
  if (!isUuid(id)) return undefined;
  const row = (
    await rowsOf<Metadata>(
      tx,
      sql`SELECT ${COLUMNS} FROM shift_templates t
    WHERE t.branch_id = ${branchId}::uuid AND t.id = ${id}::uuid ${lock ? sql`FOR NO KEY UPDATE` : sql``}`,
    )
  )[0];
  if (row === undefined) return undefined;
  // A separate statement after acquiring the lock sees segments committed by the prior writer.
  const segments = await rowsOf<ShiftTemplateSegment>(
    tx,
    sql`SELECT to_char(starts_local, 'HH24:MI') AS "startsLocal",
    to_char(ends_local, 'HH24:MI') AS "endsLocal" FROM shift_template_segments
    WHERE template_id = ${id}::uuid AND branch_id = ${branchId}::uuid ORDER BY position`,
  );
  return { ...row, segments };
}

export async function insertTemplate(tx: Tx, branchId: string, name: string): Promise<Metadata> {
  return (
    await rowsOf<Metadata>(
      tx,
      sql`INSERT INTO shift_templates AS t (id, tenant_id, branch_id, name)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${name}) RETURNING ${COLUMNS}`,
    )
  )[0]!;
}
export async function replaceSegments(
  tx: Tx,
  templateId: string,
  branchId: string,
  segments: readonly ShiftTemplateSegment[],
) {
  try {
    await tx.execute(
      sql`DELETE FROM shift_template_segments WHERE template_id = ${templateId}::uuid AND branch_id = ${branchId}::uuid`,
    );
    for (const [index, s] of segments.entries())
      await tx.execute(sql`INSERT INTO shift_template_segments
      (id, tenant_id, template_id, branch_id, position, starts_local, ends_local)
      VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${templateId}::uuid,
        ${branchId}::uuid, ${index + 1}, ${s.startsLocal}::time, ${s.endsLocal}::time)`);
  } catch (e) {
    if (isOverlap(e)) throw new AppException(400, SHIFT_ERROR_CODES.SHIFT_OVERLAP);
    throw e;
  }
}
export async function updateTemplate(
  tx: Tx,
  id: string,
  name: string,
  status: Metadata['status'],
  version: number,
) {
  return (
    await rowsOf<Metadata>(
      tx,
      sql`UPDATE shift_templates t SET name = ${name}, status = ${status},
    version = ${version + 1}, updated_at = now() WHERE t.id = ${id}::uuid RETURNING ${COLUMNS}`,
    )
  )[0]!;
}
export function isNameTaken(error: unknown): boolean {
  let e = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth++) {
    const x = e as Record<string, unknown>;
    if (x.code === '23505' && x.constraint === 'shift_templates_active_name_key') return true;
    e = x.cause;
  }
  return false;
}
