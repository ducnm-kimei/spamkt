// All queries run in the caller's withTenant transaction, including anonymous reads.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import {
  DEFAULT_SCALARS,
  findSettings,
  listHours,
  listClosures,
} from '../branch-settings.repository.js';
export type Link = {
  id: string;
  customerId: string;
  branchId: string;
  kind: 'booking' | 'proposal';
  expiresAt: Date | string;
  displayName: string;
  phone: string | null;
  serviceName: string | null;
  durationMinutes: number | null;
  originalStartsAt: Date | string | null;
  proposedStartsAt: Date | string | null;
};
export async function tenantStatus(tx: Tx) {
  return (
    await tx.execute<{ status: string; name: string; settings: unknown }>(sql`
    SELECT status,name,settings FROM tenants WHERE id=current_setting('app.tenant_id')::uuid`)
  ).rows[0];
}
export async function findLinkByDigest(tx: Tx, digest: Buffer) {
  return (
    await tx.execute<Link>(sql`SELECT l.id,l.customer_id AS "customerId",
    l.branch_id AS "branchId",l.purpose AS kind,l.expires_at AS "expiresAt",
    coalesce(c.display_name,c.full_name,'Khách hàng') AS "displayName",
    (SELECT value FROM customer_identities i WHERE i.customer_id=c.id AND i.kind='phone'
      ORDER BY i.created_at,i.id LIMIT 1) AS phone,
    s.name AS "serviceName",(extract(epoch FROM (a.proposed_ends_at-a.proposed_starts_at))/60)::int AS "durationMinutes",
    a.starts_at AS "originalStartsAt",a.proposed_starts_at AS "proposedStartsAt"
    FROM booking_links l JOIN customers c ON c.id=l.customer_id
    JOIN branches b ON b.id=l.branch_id AND b.status='active'
    LEFT JOIN appointments a ON a.id=l.appointment_id LEFT JOIN services s ON s.id=a.service_id
    WHERE l.token_digest=${digest} AND l.revoked_at IS NULL AND l.expires_at>clock_timestamp()
      AND c.merged_into_id IS NULL AND (l.purpose='booking' OR a.status='proposed')`)
  ).rows[0];
}
export async function branchInfo(tx: Tx, branchId: string) {
  const row = (
    await tx.execute<{ name: string; phone: string | null; now: number }>(sql`
    SELECT name,phone_e164 AS phone,(extract(epoch FROM clock_timestamp())*1000)::float8 AS now
    FROM branches WHERE id=${branchId}::uuid`)
  ).rows[0]!;
  const settings = (await findSettings(tx, branchId, false)) ?? DEFAULT_SCALARS;
  return {
    ...row,
    ...settings,
    hours: await listHours(tx, branchId),
    closures: await listClosures(tx, branchId),
  };
}
