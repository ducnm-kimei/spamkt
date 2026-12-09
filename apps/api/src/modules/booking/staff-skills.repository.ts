// S4-05e; erd.md §14 (branch_performers, staff_skills); migration 0054. Inside the caller's
// withTenant (RLS). Lock order: services, users, then branch_performers (decision 40).
import { type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

export type PerformerRow = {
  userId: string;
  displayName: string;
  isDoctor: boolean;
  status: 'active' | 'inactive' | null;
  serviceIds: string[];
};
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;

/** Active users holding a role at the branch (or chain-wide), with their performer row if any. */
export const listPerformers = (tx: Tx, branchId: string) =>
  rowsOf<PerformerRow>(
    tx,
    sql`SELECT u.id::text AS "userId", u.full_name AS "displayName",
      COALESCE(p.is_doctor, false) AS "isDoctor", p.status AS "status",
      COALESCE((SELECT array_agg(k.service_id::text ORDER BY k.service_id) FROM staff_skills k
        WHERE k.branch_id = ${branchId}::uuid AND k.user_id = u.id), '{}') AS "serviceIds"
      FROM users u
      LEFT JOIN branch_performers p ON p.branch_id = ${branchId}::uuid AND p.user_id = u.id
      WHERE u.status = 'active' AND EXISTS (SELECT 1 FROM user_branch_roles r
        WHERE r.user_id = u.id AND (r.branch_id = ${branchId}::uuid OR r.branch_id IS NULL))
      ORDER BY u.full_name, u.id`,
  );

/** Whether `userId` is an active user with a role at the branch or chain-wide. */
export async function isEligible(tx: Tx, branchId: string, userId: string) {
  return (
    (
      await rowsOf(
        tx,
        sql`SELECT 1 FROM users u WHERE u.id = ${userId}::uuid AND u.status = 'active'
          AND EXISTS (SELECT 1 FROM user_branch_roles r WHERE r.user_id = u.id
            AND (r.branch_id = ${branchId}::uuid OR r.branch_id IS NULL))`,
      )
    ).length > 0
  );
}

export const currentSkills = async (tx: Tx, branchId: string, userId: string) =>
  (
    await rowsOf<{ id: string }>(
      tx,
      sql`SELECT service_id::text AS "id" FROM staff_skills
        WHERE branch_id = ${branchId}::uuid AND user_id = ${userId}::uuid`,
    )
  ).map((r) => r.id);

/** Locks the given services FOR SHARE in id order; returns the ids of the active ones. */
export async function lockServices(tx: Tx, ids: string[]) {
  if (ids.length === 0) return new Set<string>();
  const rows = await rowsOf<{ id: string; status: string }>(
    tx,
    sql`SELECT id::text AS "id", status FROM services WHERE id = ANY(${sql.param(ids)}::uuid[])
      ORDER BY id FOR SHARE`,
  );
  return new Set(rows.filter((r) => r.status === 'active').map((r) => r.id));
}

/** Locks the user before creating/locking its performer row; returns the performer flags. */
export async function lockPerformer(tx: Tx, branchId: string, userId: string) {
  await tx.execute(sql`SELECT id FROM users WHERE id = ${userId}::uuid
    ORDER BY id FOR NO KEY UPDATE`);
  await tx.execute(
    sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${userId}::uuid)
      ON CONFLICT DO NOTHING`,
  );
  return (
    await rowsOf<{ isDoctor: boolean; status: 'active' | 'inactive' }>(
      tx,
      sql`SELECT is_doctor AS "isDoctor", status FROM branch_performers
        WHERE branch_id = ${branchId}::uuid AND user_id = ${userId}::uuid FOR UPDATE`,
    )
  )[0]!;
}

export const updatePerformer = (
  tx: Tx,
  branchId: string,
  userId: string,
  isDoctor: boolean,
  status: string,
) =>
  tx.execute(
    sql`UPDATE branch_performers SET is_doctor = ${isDoctor}, status = ${status}, updated_at = now()
      WHERE branch_id = ${branchId}::uuid AND user_id = ${userId}::uuid`,
  );

export const removeSkills = (tx: Tx, branchId: string, userId: string, ids: string[]) =>
  ids.length === 0
    ? Promise.resolve()
    : tx.execute(
        sql`DELETE FROM staff_skills WHERE branch_id = ${branchId}::uuid
          AND user_id = ${userId}::uuid AND service_id = ANY(${sql.param(ids)}::uuid[])`,
      );

export const addSkills = async (tx: Tx, branchId: string, userId: string, ids: string[]) => {
  for (const id of ids)
    await tx.execute(
      sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
        VALUES (current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${userId}::uuid,
          ${id}::uuid)`,
    );
};
