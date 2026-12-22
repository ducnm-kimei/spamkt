// S12-01c: reads and lookups of the customer portal booking API (CLAUDE.md invariants 1, 2, 7).
// Every statement runs inside the caller's withTenant. "Own" = the customer or any profile merged
// into them (customerLineage); an appointment of anyone else is simply not found. The DTO is
// customer-facing: no performer, resource, notes, contact fields, source or customer id.
import {
  maskPhonesInText,
  pastDueCutoffMs,
  PORTAL_APPOINTMENT_TAB_STATUSES,
  type PortalAppointment,
  type PortalAppointmentList,
  type PortalAppointmentTab,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { pastDueWhere } from '../../booking/appointment-past-due.js';
import { isUuid } from '../../booking/booking-access.js';
import { customerLineage } from '../../customer/customer-merge.repository.js';
import { branchServices, publishedBranch } from '../public/portal-public.repository.js';

const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const own = (customerId: string) =>
  sql`a.customer_id = ANY(${customerLineage(sql`${customerId}::uuid`)})`;
const iso = (value: string | Date) => new Date(value).toISOString();

type Row = {
  id: string;
  status: PortalAppointment['status'];
  version: number;
  startsAt: string | Date;
  endsAt: string | Date;
  serviceName: string;
  branchName: string;
  proposedStartsAt: string | Date | null;
  proposedEndsAt: string | Date | null;
  proposedExpiresAt: string | Date | null;
  closedReason: 'past_due' | null;
  cursorAt: string;
};

const select = async (tx: Tx, where: SQL, tail: SQL = sql``) =>
  (
    await tx.execute<Row>(sql`
      SELECT a.id::text AS id, a.status, a.version, a.starts_at AS "startsAt", a.ends_at AS "endsAt",
        s.name AS "serviceName", b.name AS "branchName",
        a.proposed_starts_at AS "proposedStartsAt", a.proposed_ends_at AS "proposedEndsAt",
        a.proposed_expires_at AS "proposedExpiresAt",
        CASE WHEN EXISTS (SELECT 1 FROM appointment_status_history h
          WHERE h.tenant_id = a.tenant_id AND h.appointment_id = a.id AND h.to_status = a.status
            AND h.actor_kind = 'system'
            AND h.reason_code IN ('appointment_expired','appointment_auto_no_show'))
          THEN 'past_due' END AS "closedReason",
        to_char(a.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
      FROM appointments a
      JOIN services s ON (s.tenant_id, s.id) = (a.tenant_id, a.service_id)
      JOIN branches b ON (b.tenant_id, b.id) = (a.tenant_id, a.branch_id)
      WHERE ${where} ${tail}`)
  ).rows;

function toDto(row: Row): PortalAppointment {
  const proposal =
    row.status === 'proposed' && row.proposedStartsAt && row.proposedEndsAt && row.proposedExpiresAt
      ? {
          startsAt: iso(row.proposedStartsAt),
          endsAt: iso(row.proposedEndsAt),
          expiresAt: iso(row.proposedExpiresAt),
        }
      : null;
  return {
    id: row.id,
    status: row.status,
    startsAt: iso(row.startsAt),
    endsAt: iso(row.endsAt),
    serviceName: maskPhonesInText(row.serviceName),
    branchName: maskPhonesInText(row.branchName),
    version: row.version,
    proposal,
    closedReason: row.closedReason,
  };
}

export async function getAppointment(
  tx: Tx,
  customerId: string,
  id: string,
): Promise<PortalAppointment | undefined> {
  if (!isUuid(id)) return undefined;
  const row = (await select(tx, sql`a.id = ${id.toLowerCase()}::uuid AND ${own(customerId)}`))[0];
  return row && toDto(row);
}

/** One page of the customer's appointments: upcoming ascending, history descending, by
 * (starts_at, id); the cursor is base64url `<starts_at>|<id>` (a bad one is a 422). A past-due
 * open row counts as history even before the job closes it (S28-06). */
export async function listAppointments(
  tx: Tx,
  customerId: string,
  query: { tab: PortalAppointmentTab; cursor?: string | undefined; limit: number },
): Promise<PortalAppointmentList> {
  const upcoming = query.tab === 'upcoming';
  let after = sql``;
  if (query.cursor !== undefined) {
    const parts = Buffer.from(query.cursor, 'base64url').toString().split('|');
    if (
      parts.length !== 2 ||
      !CURSOR_AT.test(parts[0]!) ||
      Number.isNaN(Date.parse(parts[0]!)) ||
      !isUuid(parts[1]!)
    )
      throw new AppException(422, 'BAD_REQUEST');
    after = sql`AND (a.starts_at, a.id) ${upcoming ? sql`>` : sql`<`} (${parts[0]!}::timestamptz, ${parts[1]!.toLowerCase()}::uuid)`;
  }
  const statuses = PORTAL_APPOINTMENT_TAB_STATUSES[query.tab].map((status) => sql`${status}`);
  const inTab = sql`a.status IN (${sql.join(statuses, sql`, `)})`;
  const due = pastDueWhere(new Date(pastDueCutoffMs(Date.now())));
  const rows = await select(
    tx,
    sql`${own(customerId)} AND ${upcoming ? sql`${inTab} AND NOT ${due}` : sql`(${inTab} OR ${due})`} ${after}`,
    upcoming
      ? sql`ORDER BY a.starts_at ASC, a.id ASC LIMIT ${query.limit + 1}`
      : sql`ORDER BY a.starts_at DESC, a.id DESC LIMIT ${query.limit + 1}`,
  );
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map(toDto),
    nextCursor:
      rows.length > page.length && last
        ? Buffer.from(`${last.cursorAt}|${last.id}`).toString('base64url')
        : null,
  };
}

/** The earlier customer_app request of this idempotency key (any profile of the customer). */
export async function findByKey(tx: Tx, customerId: string, key: string) {
  const { rows } = await tx.execute<{ id: string; status: string }>(sql`
    SELECT a.id::text AS id, a.status FROM appointments a
     WHERE a.source = 'customer_app' AND a.idempotency_key = ${key} AND ${own(customerId)}
     LIMIT 1`);
  return rows[0];
}

/** The customer's own live portal hold, or undefined (unknown, someone else's, released). */
export async function liveHold(tx: Tx, customerId: string, holdId: string) {
  const { rows } = await tx.execute<{ branchId: string }>(sql`
    SELECT branch_id::text AS "branchId" FROM appointment_holds
     WHERE kind = 'portal' AND id = ${holdId}::uuid AND customer_id = ${customerId}::uuid
       AND released_at IS NULL LIMIT 1`);
  return rows[0];
}

/** The branch is published in the portal and offers the service there; else 404 NOT_FOUND. */
export async function requirePublished(tx: Tx, branchId: string, serviceId: string) {
  const offered =
    (await publishedBranch(tx, branchId)) !== undefined &&
    (await branchServices(tx, branchId)).some((s) => s.id === serviceId.toLowerCase());
  if (!offered) throw new AppException(404, 'NOT_FOUND');
}

/** The proposed start of an own appointment (ISO), for the proposal-failed notice. */
export async function proposedStartsAt(tx: Tx, customerId: string, id: string) {
  if (!isUuid(id)) return undefined;
  const { rows } = await tx.execute<{ at: string | Date | null }>(sql`
    SELECT a.proposed_starts_at AS at FROM appointments a
     WHERE a.id = ${id.toLowerCase()}::uuid AND ${own(customerId)}`);
  const at = rows[0]?.at;
  return at ? iso(at) : undefined;
}
