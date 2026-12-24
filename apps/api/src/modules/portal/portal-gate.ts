import {
  API_ERROR_CODES,
  planHasCustomerApp,
  planHasCustomerAppPhase2,
  PORTAL_ERROR_CODES,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';

export type PortalState = 'available' | 'suspended' | 'plan_missing' | 'disabled';

/** Read through tenant RLS on every call, including after a settings toggle or plan change. */
export async function portalState(tx: Tx): Promise<PortalState> {
  const { rows } = await tx.execute<{
    status: string;
    features: string[] | null;
    enabled: boolean | null;
  }>(sql`
    SELECT t.status, p.features, ps.enabled FROM tenants t
    LEFT JOIN subscriptions s ON s.tenant_id = t.id
    LEFT JOIN plans p ON p.id = s.plan_id
    LEFT JOIN portal_settings ps ON ps.tenant_id = t.id
    WHERE t.id = current_setting('app.tenant_id')::uuid`);
  const row = rows[0];
  if (row?.status === 'suspended') return 'suspended';
  if (!planHasCustomerApp(row?.features ?? [])) return 'plan_missing';
  return row?.enabled === true ? 'available' : 'disabled';
}

/** Whether the tenant's plan carries customer_app, for reads that leave data out instead of failing. */
export async function hasPortalPlan(tx: Tx): Promise<boolean> {
  const { rows } = await tx.execute<{ features: string[] }>(sql`SELECT p.features
    FROM subscriptions s JOIN plans p ON p.id = s.plan_id
    WHERE s.tenant_id = current_setting('app.tenant_id')::uuid`);
  return planHasCustomerApp(rows[0]?.features ?? []);
}

/** Staff may configure a disabled portal; only the plan feature is required. */
export async function requirePortalPlan(tx: Tx): Promise<void> {
  if (!(await hasPortalPlan(tx))) throw new AppException(403, PORTAL_ERROR_CODES.PORTAL_DISABLED);
}

export async function requirePortalAvailable(tx: Tx): Promise<void> {
  if ((await portalState(tx)) !== 'available')
    throw new AppException(404, PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE);
}

/** S20-04: phase 2 endpoints are invisible (plain 404) unless the plan carries customer_app_phase2. */
export async function requirePortalPhase2(tx: Tx): Promise<void> {
  const { rows } = await tx.execute<{ features: string[] }>(sql`SELECT p.features
    FROM subscriptions s JOIN plans p ON p.id = s.plan_id
    WHERE s.tenant_id = current_setting('app.tenant_id')::uuid`);
  if (!planHasCustomerAppPhase2(rows[0]?.features ?? []))
    throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
}
