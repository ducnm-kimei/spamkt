// S8-07a; permissions.md §7.10. Re-read permissions inside the tenant transaction.
import * as shared from '@spamkt/shared';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';

export type Actor = { tenantId: string; userId: string };
export const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
export const isUuid = (id: string) => z.uuid().safeParse(id).success;
export const inventoryTx = <T>(
  actor: Actor,
  fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>,
) =>
  withTenant(actor.tenantId, async (tx) => {
    const loaded = await loadEffectivePermissions(tx, actor.userId);
    if (loaded === undefined)
      throw new AppException(401, shared.AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
    return fn(tx, loaded.effective);
  });
export function requireReader(p: shared.EffectivePermissions) {
  if (
    shared.scopeOf(p, 'inventory.view') === undefined &&
    shared.scopeOf(p, 'inventory.manage') === undefined
  )
    throw new AppException(403, PERMISSION_DENIED);
}
export function requireManageAll(p: shared.EffectivePermissions) {
  if (shared.scopeOf(p, 'inventory.manage')?.all !== true)
    throw new AppException(403, PERMISSION_DENIED);
}
export type Coverage = { all: boolean; branchIds: string[] };
export function coverageOf(
  p: shared.EffectivePermissions,
  keys: readonly shared.Permission[],
): Coverage {
  const branchIds = new Set<string>();
  let all = false;
  for (const key of keys) {
    const scope = shared.scopeOf(p, key);
    all ||= scope?.all === true;
    for (const id of scope?.branchIds ?? []) branchIds.add(id.toLowerCase());
  }
  return { all, branchIds: [...branchIds].sort() };
}
export const covers = (cov: Coverage, branchId: string | null) =>
  cov.all ||
  (branchId !== null && cov.branchIds.some((id) => id.toLowerCase() === branchId.toLowerCase()));
export const costCoverage = (p: shared.EffectivePermissions): Coverage | null =>
  shared.scopeOf(p, 'inventory.cost_view') === undefined
    ? null
    : coverageOf(p, ['inventory.cost_view']);
export const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
export function hasPgError(
  error: unknown,
  code: string,
  test: (x: Record<string, unknown>) => boolean,
) {
  let e = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth++) {
    const x = e as Record<string, unknown>;
    if (x.code === code && test(x)) return true;
    e = x.cause;
  }
  return false;
}
export function parsePage(query: { limit?: unknown; cursor?: unknown }): {
  limit: number;
  cursorId?: string;
} {
  const value = query.limit === undefined ? '50' : query.limit;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || +value < 1 || +value > 50)
    throw badRequest();
  if (query.cursor === undefined) return { limit: +value };
  if (typeof query.cursor !== 'string') throw badRequest();
  const id = Buffer.from(query.cursor, 'base64url').toString('utf8');
  if (!isUuid(id) || Buffer.from(id).toString('base64url') !== query.cursor) throw badRequest();
  return { limit: +value, cursorId: id };
}
export function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? Buffer.from(items.at(-1)!.id).toString('base64url') : null,
  };
}
