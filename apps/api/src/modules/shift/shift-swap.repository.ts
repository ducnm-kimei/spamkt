import { utcMsToLocal, type ShiftSwapDto } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';

const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
const projection = sql`id::text, branch_id::text AS "branchId", user_id::text AS "userId",
  source_work_date::text AS "sourceWorkDate", target_work_date::text AS "targetWorkDate",
  target_template_id::text AS "targetTemplateId", reason, status,
  decided_by::text AS "decidedBy",
  CASE WHEN decided_at IS NULL THEN NULL ELSE to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END AS "decidedAt",
  decision_reason AS "decisionReason", version`;

export const insertSwap = async (
  tx: Tx,
  input: Pick<
    ShiftSwapDto,
    'branchId' | 'userId' | 'sourceWorkDate' | 'targetWorkDate' | 'targetTemplateId' | 'reason'
  >,
) => {
  const row = (
    await rowsOf<ShiftSwapDto & Record<string, unknown>>(
      tx,
      sql`INSERT INTO shift_swap_requests
    (id, tenant_id, branch_id, user_id, source_work_date, target_work_date, target_template_id, reason)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${input.branchId}::uuid,
      ${input.userId}::uuid, ${input.sourceWorkDate}::date, ${input.targetWorkDate}::date,
      ${input.targetTemplateId}::uuid, ${input.reason}) RETURNING ${projection}`,
    )
  )[0];
  if (!row) throw new Error('shift-swap insert returned no row');
  return row;
};

export const listSwaps = (
  tx: Tx,
  branchId: string,
  fromMs: number,
  toMs: number,
  status?: string,
  onlyUserId?: string,
) =>
  rowsOf<ShiftSwapDto & Record<string, unknown>>(
    tx,
    sql`SELECT ${projection} FROM shift_swap_requests
    WHERE branch_id = ${branchId}::uuid
      AND LEAST(source_work_date, target_work_date) <= ${utcMsToLocal(toMs - 1).date}::date
      AND GREATEST(source_work_date, target_work_date) >= ${utcMsToLocal(fromMs).date}::date
      ${status === undefined ? sql`` : sql`AND status = ${status}`}
      ${onlyUserId === undefined ? sql`` : sql`AND user_id = ${onlyUserId}::uuid`}
    ORDER BY source_work_date, id LIMIT 500`,
  );

export const findSwap = (tx: Tx, branchId: string, id: string) =>
  rowsOf<ShiftSwapDto & Record<string, unknown>>(
    tx,
    sql`SELECT ${projection} FROM shift_swap_requests
    WHERE branch_id = ${branchId}::uuid AND id = ${id}::uuid`,
  ).then((rows) => rows[0]);
export const findSwapForUpdate = (tx: Tx, branchId: string, id: string) =>
  rowsOf<ShiftSwapDto & Record<string, unknown>>(
    tx,
    sql`SELECT ${projection} FROM shift_swap_requests
    WHERE branch_id = ${branchId}::uuid AND id = ${id}::uuid FOR UPDATE`,
  ).then((rows) => rows[0]);
export const performerOf = (tx: Tx, branchId: string, id: string) =>
  rowsOf<{ userId: string }>(
    tx,
    sql`SELECT user_id::text AS "userId" FROM shift_swap_requests
    WHERE branch_id = ${branchId}::uuid AND id = ${id}::uuid`,
  ).then((rows) => rows[0]?.userId);

export const swapCas = (
  tx: Tx,
  id: string,
  version: number,
  status: 'approved' | 'rejected',
  deciderId: string,
  reason: string | null,
) =>
  rowsOf<ShiftSwapDto & Record<string, unknown>>(
    tx,
    sql`UPDATE shift_swap_requests SET status = ${status},
    decided_by = ${deciderId}::uuid, decided_at = clock_timestamp(), decision_reason = ${reason},
    version = version + 1, updated_at = clock_timestamp()
    WHERE id = ${id}::uuid AND version = ${version} AND status = 'pending'
    RETURNING ${projection}`,
  ).then((rows) => rows[0]);
export const cancelSwap = (tx: Tx, id: string, version: number) =>
  rowsOf<ShiftSwapDto & Record<string, unknown>>(
    tx,
    sql`UPDATE shift_swap_requests SET status = 'cancelled',
    version = version + 1, updated_at = clock_timestamp() WHERE id = ${id}::uuid AND version = ${version}
    AND status = 'pending' RETURNING ${projection}`,
  ).then((rows) => rows[0]);
export const insertSwapHistory = (
  tx: Tx,
  requestId: string,
  from: string | null,
  to: string,
  actorId: string,
) =>
  tx.execute(sql`INSERT INTO shift_swap_request_history (id, tenant_id, request_id, from_status, to_status, actor_user_id)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${requestId}::uuid, ${from}, ${to}, ${actorId}::uuid)`);
export const sourceShiftCount = (tx: Tx, branchId: string, userId: string, date: string) =>
  rowsOf<{ count: number }>(
    tx,
    sql`SELECT count(*)::int AS count FROM shifts WHERE branch_id = ${branchId}::uuid
    AND user_id = ${userId}::uuid AND work_date = ${date}::date`,
  ).then((rows) => rows[0]!.count);

/** Call after lockPerformers so concurrent creates and decisions serialize on this source. */
export const hasPendingSource = (tx: Tx, branchId: string, userId: string, workDate: string) =>
  rowsOf<{ id: string }>(
    tx,
    sql`SELECT id::text FROM shift_swap_requests WHERE branch_id = ${branchId}::uuid
      AND user_id = ${userId}::uuid AND source_work_date = ${workDate}::date
      AND status = 'pending' LIMIT 1`,
  ).then((rows) => rows.length > 0);
