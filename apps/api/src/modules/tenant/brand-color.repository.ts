// The spa's one brand colour (S21-05b, Q-87 default (a)): the tenant JSONB colour wins, the portal
// column is the fallback, and a portal column still at its default counts as "not chosen".
import { PORTAL_DEFAULT_PRIMARY_COLOR, resolveBrandColor } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

/** The effective colour for the caller's tenant (RLS + `app.tenant_id`), or null when none chosen. */
export async function readEffectiveBrandColor(tx: Tx): Promise<string | null> {
  const { rows } = await tx.execute<{
    tenant_value: string | null;
    portal_value: string | null;
  }>(sql`
    SELECT t.settings->>'brandColor' AS tenant_value, ps.primary_color AS portal_value
    FROM tenants t LEFT JOIN portal_settings ps ON ps.tenant_id = t.id
    WHERE t.id = current_setting('app.tenant_id')::uuid`);
  const r = rows[0];
  return r === undefined
    ? null
    : resolveBrandColor(
        r.tenant_value,
        r.portal_value === PORTAL_DEFAULT_PRIMARY_COLOR ? null : r.portal_value,
      );
}

/**
 * Mirror a new tenant colour into an existing portal row (none is created). Always bumps the version
 * (callers run it only when the effective colour changed), so an open portal form that showed the
 * old effective colour fails with 409 even when the column already held the new value.
 */
export async function syncPortalBrandColor(tx: Tx, hex: string, userId: string): Promise<void> {
  await tx.execute(sql`UPDATE portal_settings SET primary_color = ${hex}, version = version + 1,
    updated_by = ${userId}::uuid, updated_at = now()`);
}
