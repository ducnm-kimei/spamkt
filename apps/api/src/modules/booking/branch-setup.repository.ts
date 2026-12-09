import type { BookingSetupInput } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { DEFAULT_SCALARS } from './branch-settings.repository.js';

const rowsOf = async <T>(tx: Tx, query: SQL) =>
  (await tx.execute<T & Record<string, unknown>>(query)).rows;

/** Reads the branch setup inside the caller's authorized withTenant transaction. */
export async function loadSetupInput(tx: Tx, branchId: string): Promise<BookingSetupInput> {
  const branch = (
    await rowsOf<{ hasOpeningHours: boolean; useShifts: boolean; maxAdvanceDays: number }>(
      tx,
      sql`SELECT EXISTS (SELECT 1 FROM branch_opening_hours h WHERE h.branch_id = b.id)
          AS "hasOpeningHours", coalesce(s.use_shifts, false) AS "useShifts",
          coalesce(s.max_advance_days, ${DEFAULT_SCALARS.maxAdvanceDays}) AS "maxAdvanceDays"
        FROM branches b LEFT JOIN branch_booking_settings s
          ON s.tenant_id = b.tenant_id AND s.branch_id = b.id
        WHERE b.id = ${branchId}::uuid AND b.status = 'active'`,
    )
  )[0];
  if (!branch) throw scopedNotFound();

  const services = await rowsOf<BookingSetupInput['services'][number]>(
    tx,
    sql`SELECT s.id::text AS id, s.name, s.requires_doctor AS "requiresDoctor",
        s.resource_kind AS "resourceKind"
      FROM branch_services bs JOIN services s
        ON s.tenant_id = bs.tenant_id AND s.id = bs.service_id
      WHERE bs.branch_id = ${branchId}::uuid AND bs.enabled AND s.status = 'active'
      ORDER BY s.sort_order, s.name, s.id`,
  );
  const resourceRows = await rowsOf<{ kind: string }>(
    tx,
    sql`SELECT DISTINCT r.kind::text AS kind FROM resources r
      WHERE r.branch_id = ${branchId}::uuid AND r.status = 'active'`,
  );
  const performers = await rowsOf<BookingSetupInput['performers'][number]>(
    tx,
    sql`SELECT p.is_doctor AS "isDoctor",
        coalesce(array_agg(DISTINCT k.service_id::text ORDER BY k.service_id::text)
          FILTER (WHERE k.service_id IS NOT NULL), ARRAY[]::text[]) AS "serviceIds",
        (EXISTS (SELECT 1 FROM shifts sh
          WHERE sh.tenant_id = p.tenant_id AND sh.branch_id = p.branch_id
            AND sh.user_id = p.user_id AND sh.ends_at > now()
            AND sh.starts_at < now() + make_interval(days => ${branch.maxAdvanceDays}::int))
          OR EXISTS (SELECT 1 FROM staff_weekly_schedules w
            WHERE w.tenant_id = p.tenant_id AND w.branch_id = p.branch_id
              AND w.user_id = p.user_id AND w.template_id IS NOT NULL)) AS "hasShift"
      FROM branch_performers p JOIN users u
        ON u.tenant_id = p.tenant_id AND u.id = p.user_id
      LEFT JOIN staff_skills k
        ON k.tenant_id = p.tenant_id AND k.branch_id = p.branch_id AND k.user_id = p.user_id
      WHERE p.branch_id = ${branchId}::uuid AND p.status = 'active' AND u.status = 'active'
        AND EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.tenant_id = p.tenant_id
          AND r.user_id = p.user_id AND (r.branch_id = p.branch_id OR r.branch_id IS NULL))
      GROUP BY p.tenant_id, p.branch_id, p.user_id, p.is_doctor
      ORDER BY p.user_id`,
  );

  return {
    hasOpeningHours: branch.hasOpeningHours,
    useShifts: branch.useShifts,
    services,
    resourceKinds: resourceRows.map(({ kind }) => kind),
    performers,
  };
}
