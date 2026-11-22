import { findAffectedAppointments, type TimeOffDto } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { loadAffectedInputs } from './shift.repository.js';

const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;

const projection = sql`id::text, branch_id::text AS "branchId", user_id::text AS "userId",
  to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startsAt",
  to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "endsAt",
  all_day AS "allDay", reason, status, requested_by::text AS "requestedBy",
  decided_by::text AS "decidedBy",
  CASE WHEN decided_at IS NULL THEN NULL ELSE to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END AS "decidedAt",
  decision_reason AS "decisionReason", version`;

export async function insertTimeOff(
  tx: Tx,
  input: Omit<TimeOffDto, 'id' | 'version' | 'decidedAt'> & {
    decidedAt?: never;
    startsAt: string;
    endsAt: string;
  },
  manager: boolean,
): Promise<TimeOffDto> {
  const id = uuidv7();
  const row = (
    await rowsOf<TimeOffDto & Record<string, unknown>>(
      tx,
      sql`INSERT INTO time_off_requests
    (id, tenant_id, branch_id, user_id, starts_at, ends_at, all_day, reason, status, requested_by, decided_by, decided_at)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${input.branchId}::uuid, ${input.userId}::uuid,
      ${input.startsAt}::timestamptz, ${input.endsAt}::timestamptz, ${input.allDay}, ${input.reason},
      ${manager ? 'approved' : 'pending'}, ${input.requestedBy}::uuid,
      ${manager ? input.requestedBy : null}::uuid, ${manager ? sql`clock_timestamp()` : sql`NULL`})
    RETURNING ${projection}`,
    )
  )[0];
  if (!row) throw new Error('time-off insert returned no row');
  return row;
}

export const overlapping = async (tx: Tx, userId: string, fromIso: string, toIso: string) =>
  (
    await rowsOf<{ id: string }>(
      tx,
      sql`SELECT id::text FROM time_off_requests
    WHERE user_id = ${userId}::uuid AND status IN ('pending', 'approved')
      AND starts_at < ${toIso}::timestamptz AND ends_at > ${fromIso}::timestamptz LIMIT 1`,
    )
  ).length > 0;

export const listTimeOff = (
  tx: Tx,
  branchId: string,
  fromMs: number,
  toMs: number,
  status?: string,
  onlyUserId?: string,
) =>
  rowsOf<TimeOffDto & Record<string, unknown>>(
    tx,
    sql`SELECT ${projection}
  FROM time_off_requests WHERE branch_id = ${branchId}::uuid
    AND starts_at < ${new Date(toMs).toISOString()}::timestamptz
    AND ends_at > ${new Date(fromMs).toISOString()}::timestamptz
    ${status === undefined ? sql`` : sql`AND status = ${status}`}
    ${onlyUserId === undefined ? sql`` : sql`AND user_id = ${onlyUserId}::uuid`}
  ORDER BY starts_at, id LIMIT 500`,
  );

export const findForUpdate = async (tx: Tx, branchId: string, id: string) =>
  (
    await rowsOf<TimeOffDto & Record<string, unknown>>(
      tx,
      sql`SELECT ${projection}
    FROM time_off_requests WHERE branch_id = ${branchId}::uuid AND id = ${id}::uuid FOR UPDATE`,
    )
  )[0];

export const findTimeOff = async (tx: Tx, branchId: string, id: string) =>
  (
    await rowsOf<TimeOffDto & Record<string, unknown>>(
      tx,
      sql`SELECT ${projection} FROM time_off_requests
        WHERE branch_id = ${branchId}::uuid AND id = ${id}::uuid`,
    )
  )[0];

export const performerOf = async (tx: Tx, branchId: string, id: string) =>
  (
    await rowsOf<{ userId: string }>(
      tx,
      sql`SELECT user_id::text AS "userId"
    FROM time_off_requests WHERE branch_id = ${branchId}::uuid AND id = ${id}::uuid`,
    )
  )[0]?.userId;

export const cancelRow = async (tx: Tx, id: string, version: number) =>
  (
    await rowsOf<TimeOffDto & Record<string, unknown>>(
      tx,
      sql`UPDATE time_off_requests
    SET status = 'cancelled', version = version + 1, updated_at = clock_timestamp()
    WHERE id = ${id}::uuid AND version = ${version} AND status = 'pending'
    RETURNING ${projection}`,
    )
  )[0];

export const decideRow = async (
  tx: Tx,
  id: string,
  version: number,
  status: 'approved' | 'rejected',
  deciderId: string,
  decisionReason: string | null,
) =>
  (
    await rowsOf<TimeOffDto & Record<string, unknown>>(
      tx,
      sql`UPDATE time_off_requests SET status = ${status}, decided_by = ${deciderId}::uuid,
        decided_at = clock_timestamp(), decision_reason = ${decisionReason},
        version = version + 1, updated_at = clock_timestamp()
        WHERE id = ${id}::uuid AND version = ${version} AND status = 'pending'
        RETURNING ${projection}`,
    )
  )[0];

export async function affectedForWindow(
  tx: Tx,
  branchId: string,
  userId: string,
  fromMs: number,
  toMs: number,
  pendingWindow?: readonly [number, number],
) {
  const input = await loadAffectedInputs(tx, branchId, userId, fromMs, toMs);
  const timeOff =
    pendingWindow === undefined
      ? input.timeOff
      : [
          ...input.timeOff,
          {
            userId,
            status: 'approved' as const,
            startMs: pendingWindow[0],
            endMs: pendingWindow[1],
          },
        ];
  const affected = findAffectedAppointments({ ...input, timeOff }).filter(
    (appointment) => appointment.reason === 'time_off',
  );
  return {
    ids: affected.slice(0, 200).map((appointment) => appointment.appointmentId),
    count: affected.length,
  };
}

export const insertHistory = (
  tx: Tx,
  requestId: string,
  from: string | null,
  to: string,
  actorId: string,
) =>
  tx.execute(sql`INSERT INTO time_off_request_history
    (id, tenant_id, request_id, from_status, to_status, actor_user_id)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${requestId}::uuid,
      ${from}, ${to}, ${actorId}::uuid)`);

const insertTimeOffOutbox = (tx: Tx, row: TimeOffDto, type: string, suffix: string) =>
  tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
    VALUES (${uuidv5(`${row.id.toLowerCase()}/${suffix}`, uuidv5.URL)}::uuid,
      current_setting('app.tenant_id')::uuid, ${type}, 1,
      ${JSON.stringify({ requestId: row.id, branchId: row.branchId, userId: row.userId, status: row.status })}::jsonb)
    ON CONFLICT DO NOTHING`);

export const insertDecidedOutbox = (tx: Tx, row: TimeOffDto) =>
  insertTimeOffOutbox(tx, row, 'time_off.decided', 'decided');
export const insertRequestedOutbox = (tx: Tx, row: TimeOffDto) =>
  insertTimeOffOutbox(tx, row, 'time_off.requested', 'requested');
export const insertCancelledOutbox = (tx: Tx, row: TimeOffDto) =>
  insertTimeOffOutbox(tx, row, 'time_off.cancelled', 'cancelled');
