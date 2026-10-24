// Tenant directory (S1-06c; CLAUDE.md invariant 1 exception 3, Q-14 (a)): the ids of every tenant,
// active or suspended, with or without a domain, read as spa_platform without a tenant context
// (withPlatform), for the Super Admin tenant list (S1-16, api only: workers hold no spa_platform
// credentials). spa_platform's only read access to tenants is SELECT (id) under the
// platform_directory policy (migration 0019), so this module cannot read any other column of a
// tenant, nor any tenant business table. Anything per tenant runs afterwards, in its own
// transaction (withPlatformTenant or withTenant), never inside this one.
import { asc, gt } from 'drizzle-orm';
import { z } from 'zod';
import { tenants } from '../../db/schema/index.js';
import { withPlatform } from '../../platform/db/index.js';

/** Largest page listTenantIdsPage returns; bounds one platform transaction. */
export const TENANT_PAGE_MAX = 1000;

const pageInput = z.object({
  afterId: z.uuid().nullable(),
  limit: z.number().int().min(1).max(TENANT_PAGE_MAX),
});

/** One page of tenant ids, ascending; `next` is the cursor for the following page, or null. */
export interface TenantIdPage {
  readonly ids: readonly string[];
  readonly next: string | null;
}

/**
 * Keyset page of tenant ids strictly after `afterId` (null: from the start), ordered by id, at most
 * `limit` ids. Pages are disjoint and, walked until `next` is null, cover every tenant that existed
 * for the whole walk. Throws a ZodError on an invalid cursor or limit, before any SQL.
 */
export async function listTenantIdsPage(
  afterId: string | null,
  limit: number,
): Promise<TenantIdPage> {
  const input = pageInput.parse({ afterId, limit });
  const rows = await withPlatform((tx) =>
    tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(input.afterId === null ? undefined : gt(tenants.id, input.afterId))
      .orderBy(asc(tenants.id))
      .limit(input.limit),
  );
  const ids = rows.map((r) => r.id);
  return { ids, next: ids.length === input.limit ? (ids.at(-1) ?? null) : null };
}
