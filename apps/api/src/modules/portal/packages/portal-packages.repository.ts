// S13-05a: reads of the customer portal package API (CLAUDE.md invariants 1, 2, 7). Every statement
// runs inside the caller's withTenant. "Own" = the customer or any profile merged into them
// (customerLineage). Explicit columns only: never price, internal note, cancel reason, usage
// reason, actor, creator or appointment id of a done session.
import {
  maskPhonesInText,
  type CustomerPackageStatus,
  daysUntilExpiry,
  isExpiringSoon,
  type PackageKind,
  type PortalPackage,
  type PortalPackageSession,
  type PortalPackageUpcoming,
  summarizeCustomerPackage,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { isUuid } from '../../booking/booking-access.js';
import { customerLineage } from '../../customer/customer-merge.repository.js';
import {
  convertedSessionsSql,
  expiredSessionsSql,
  takenSessionsSql,
  usedSessionsSql,
} from '../../customer/packages/customer-package-ledger.repository.js';

const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const tenant = sql`current_setting('app.tenant_id')::uuid`;
const vnToday = sql`(clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
const isoMicros = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const iso = (value: string | Date) => new Date(value).toISOString();
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, q: SQL) =>
  (await tx.execute<T>(q)).rows;

const live = sql`p.status = 'active' AND (p.expires_on IS NULL OR p.expires_on >= ${vnToday})`;
const lineage = (customerId: string) => customerLineage(sql`${customerId}::uuid`);

/** Future, booked (confirmed/checked-in/in-progress) appointments of the customer that a line of package `p` with sessions
 * left can serve (same service, package branch if it has one). */
const UPCOMING_BOOKED = ['confirmed', 'checked_in', 'in_progress'] as const;
const upcomingWhere = (customerId: string) => {
  // Booked visits only: pending/proposed show a time that may still change (US-KH-12).
  const statuses = UPCOMING_BOOKED.map((s) => sql`${s}`);
  return sql`a.tenant_id = ${tenant} AND a.customer_id = ANY (${lineage(customerId)})
    AND a.status IN (${sql.join(statuses, sql`, `)}) AND a.starts_at > now()
    AND (p.branch_id IS NULL OR a.branch_id = p.branch_id)
    AND a.service_id IN (SELECT i.service_id FROM customer_package_items i
      WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id
        AND (i.sessions_included IS NULL
          OR ${takenSessionsSql(sql`i.id`)} < i.sessions_included))`;
};

type Cursor = { at: string; id: string };
const encode = (at: string, id: string) => Buffer.from(`${at}|${id}`).toString('base64url');
function decode(cursor: string | undefined): Cursor | undefined {
  if (cursor === undefined) return undefined;
  const parts = Buffer.from(cursor, 'base64url').toString().split('|');
  if (
    parts.length !== 2 ||
    !CURSOR_AT.test(parts[0]!) ||
    Number.isNaN(Date.parse(parts[0]!)) ||
    !isUuid(parts[1]!)
  )
    throw new AppException(422, 'BAD_REQUEST');
  return { at: parts[0]!, id: parts[1]!.toLowerCase() };
}

type PackageRow = {
  id: string;
  title: string;
  kind: PackageKind;
  branchName: string | null;
  expiresOn: string | null;
  status: CustomerPackageStatus;
  vnToday: string;
  cursorAt: string;
  nextSessionAt: string | Date | null;
  items: {
    id: string;
    serviceName: string;
    sessionsIncluded: number | null;
    used: number;
    expired: number;
    converted: number;
  }[];
};

async function selectPackages(
  tx: Tx,
  customerId: string,
  filter: SQL,
  limit: number,
): Promise<(PortalPackage & { cursorAt: string })[]> {
  const rows = await rowsOf<PackageRow>(
    tx,
    sql`SELECT p.id, p.title, p.kind, b.name AS "branchName", p.expires_on::text AS "expiresOn", p.status,
        ${vnToday}::text AS "vnToday", ${isoMicros(sql`p.created_at`)} AS "cursorAt",
        (SELECT coalesce(json_agg(json_build_object('id', i.id, 'serviceName', s.name,
            'sessionsIncluded', i.sessions_included,
            'used', ${usedSessionsSql(sql`i.id`)},
            'expired', ${expiredSessionsSql(sql`i.id`)},
            'converted', ${convertedSessionsSql(sql`i.id`)}) ORDER BY i.created_at, i.id), '[]'::json)
          FROM customer_package_items i
          JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
          WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id) AS items,
        CASE WHEN ${live} THEN (SELECT min(a.starts_at) FROM appointments a
          WHERE ${upcomingWhere(customerId)}) END AS "nextSessionAt"
      FROM customer_packages p
      LEFT JOIN branches b ON b.tenant_id = p.tenant_id AND b.id = p.branch_id
      WHERE p.tenant_id = ${tenant} AND p.customer_id = ANY (${lineage(customerId)})
        AND p.status <> 'cancelled' AND (${filter})
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT ${limit}`,
  );
  return rows.map((row) => {
    const summary = summarizeCustomerPackage({
      kind: row.kind,
      status: row.status,
      expiresOn: row.expiresOn,
      vnToday: row.vnToday,
      items: row.items,
    });
    return {
      id: row.id,
      title: maskPhonesInText(row.title),
      displayStatus: summary.displayStatus as PortalPackage['displayStatus'],
      expiresOn: row.expiresOn,
      daysLeft:
        row.expiresOn !== null &&
        isExpiringSoon(
          { expiresOn: row.expiresOn, displayStatus: summary.displayStatus },
          row.vnToday,
        )
          ? daysUntilExpiry(row.expiresOn, row.vnToday)
          : null,
      branchName: row.branchName === null ? null : maskPhonesInText(row.branchName),
      totalSessions: summary.totalSessions,
      usedSessions: summary.usedSessions,
      remainingSessions: summary.remainingSessions,
      nextSessionAt: row.nextSessionAt === null ? null : iso(row.nextSessionAt),
      items: row.items.map((item) => ({
        id: item.id,
        serviceName: maskPhonesInText(item.serviceName),
        sessionsIncluded: item.sessionsIncluded,
        used: item.used,
        remaining:
          item.sessionsIncluded === null
            ? null
            : item.sessionsIncluded - item.used - item.expired - item.converted,
      })),
      cursorAt: row.cursorAt,
    };
  });
}

const strip = (row: PortalPackage & { cursorAt: string }): PortalPackage => {
  const { cursorAt, ...rest } = row;
  void cursorAt;
  return rest;
};

export async function listPackages(
  tx: Tx,
  customerId: string,
  query: { cursor?: string | undefined; limit: number },
): Promise<{ items: PortalPackage[]; nextCursor: string | null }> {
  const after = decode(query.cursor);
  const rows = await selectPackages(
    tx,
    customerId,
    after ? sql`(p.created_at, p.id) < (${after.at}::timestamptz, ${after.id}::uuid)` : sql`true`,
    query.limit + 1,
  );
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map(strip),
    nextCursor: rows.length > page.length && last ? encode(last.cursorAt, last.id) : null,
  };
}

/** Totals over the live packages (not expired, not completed, not cancelled). Time packages count
 * in `activeCount` only: they have no session total to compare the used ones with. Sessions turned
 * into balance (S33-01) leave the total. */
export async function packageSummary(tx: Tx, customerId: string) {
  const rows = await rowsOf<{ activeCount: number; usedSessions: number; totalSessions: number }>(
    tx,
    sql`SELECT count(DISTINCT p.id)::int AS "activeCount",
        coalesce(sum(${usedSessionsSql(sql`i.id`)}) FILTER (WHERE p.kind = 'sessions'), 0)::int
          AS "usedSessions",
        coalesce(sum(i.sessions_included - ${convertedSessionsSql(sql`i.id`)})
          FILTER (WHERE p.kind = 'sessions'), 0)::int
          AS "totalSessions"
      FROM customer_packages p
      JOIN customer_package_items i ON i.tenant_id = p.tenant_id AND i.package_id = p.id
      WHERE p.tenant_id = ${tenant} AND p.customer_id = ANY (${lineage(customerId)})
        AND ${live}`,
  );
  return rows[0] ?? { activeCount: 0, usedSessions: 0, totalSessions: 0 };
}

export async function getPackage(
  tx: Tx,
  customerId: string,
  id: string,
): Promise<PortalPackage | undefined> {
  if (!isUuid(id)) return undefined;
  const row = (await selectPackages(tx, customerId, sql`p.id = ${id.toLowerCase()}::uuid`, 1))[0];
  return row && strip(row);
}

export async function upcomingFor(
  tx: Tx,
  customerId: string,
  packageId: string,
): Promise<PortalPackageUpcoming[]> {
  const rows = await rowsOf<{
    id: string;
    startsAt: string | Date;
    serviceName: string;
    branchName: string;
  }>(
    tx,
    sql`SELECT a.id, a.starts_at AS "startsAt", s.name AS "serviceName", br.name AS "branchName"
      FROM customer_packages p
      JOIN appointments a ON ${upcomingWhere(customerId)}
      JOIN services s ON s.tenant_id = a.tenant_id AND s.id = a.service_id
      JOIN branches br ON br.tenant_id = a.tenant_id AND br.id = a.branch_id
      WHERE p.tenant_id = ${tenant} AND p.id = ${packageId}::uuid
      ORDER BY a.starts_at, a.id
      LIMIT 10`,
  );
  return rows.map((row) => ({
    id: row.id,
    startsAt: iso(row.startsAt),
    serviceName: maskPhonesInText(row.serviceName),
    branchName: maskPhonesInText(row.branchName),
  }));
}

/** Done sessions of one (already scope-checked) package, newest first; reversed uses, the
 * reversals themselves and expiry rows are left out. */
export async function listSessions(
  tx: Tx,
  packageId: string,
  query: { cursor?: string | undefined; limit: number },
): Promise<{ items: PortalPackageSession[]; nextCursor: string | null }> {
  const after = decode(query.cursor);
  const at = sql`coalesce(a.starts_at, u.created_at)`;
  const rows = await rowsOf<{
    id: string;
    serviceName: string;
    source: 'auto' | 'manual';
    cursorAt: string;
  }>(
    tx,
    sql`SELECT u.id, s.name AS "serviceName",
        CASE u.kind WHEN 'auto' THEN 'auto' ELSE 'manual' END AS source,
        ${isoMicros(at)} AS "cursorAt"
      FROM customer_package_usages u
      JOIN customer_package_items i ON i.tenant_id = u.tenant_id AND i.id = u.package_item_id
      JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
      LEFT JOIN appointments a ON a.tenant_id = u.tenant_id AND a.id = u.appointment_id
      WHERE u.tenant_id = ${tenant} AND u.package_id = ${packageId}::uuid
        AND u.kind IN ('auto', 'manual_use')
        AND NOT EXISTS (SELECT 1 FROM customer_package_usages r
          WHERE r.tenant_id = u.tenant_id AND r.reverses_usage_id = u.id)
        ${after ? sql`AND (${at}, u.id) < (${after.at}::timestamptz, ${after.id}::uuid)` : sql``}
      ORDER BY ${at} DESC, u.id DESC
      LIMIT ${query.limit + 1}`,
  );
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      at: iso(row.cursorAt),
      serviceName: maskPhonesInText(row.serviceName),
      source: row.source,
    })),
    nextCursor: rows.length > page.length && last ? encode(last.cursorAt, last.id) : null,
  };
}
