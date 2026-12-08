import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';

export async function publicSettings(tx: Tx) {
  const { rows } = await tx.execute<{
    display_name: string;
    intro: string | null;
    primary_color: string;
    show_prices: boolean;
    logo_key: string | null;
    cover_key: string | null;
  }>(
    sql`SELECT display_name, intro, primary_color, show_prices, logo_key, cover_key FROM portal_settings`,
  );
  return rows[0];
}
export async function publishedBranches(tx: Tx) {
  const { rows } = await tx.execute<{ id: string; name: string; address: string | null }>(sql`
    SELECT b.id, b.name, b.address FROM portal_branches pb
    JOIN branches b ON b.tenant_id = pb.tenant_id AND b.id = pb.branch_id
    WHERE pb.published AND b.status = 'active'
    ORDER BY pb.sort_order, lower(b.name), b.id`);
  return rows;
}
export async function publishedServices(tx: Tx) {
  const { rows } = await tx.execute<{
    id: string;
    name: string;
    category: string | null;
    duration_minutes: number;
    price_vnd: number | null;
  }>(sql`SELECT s.id, s.name, s.category, s.duration_minutes, s.price_vnd FROM portal_services ps
    JOIN services s ON s.tenant_id = ps.tenant_id AND s.id = ps.service_id
    WHERE ps.published AND s.status = 'active' AND EXISTS (
      SELECT 1 FROM branch_services bs
      JOIN portal_branches pb ON pb.tenant_id = bs.tenant_id AND pb.branch_id = bs.branch_id
      JOIN branches b ON b.tenant_id = pb.tenant_id AND b.id = pb.branch_id
      WHERE bs.tenant_id = s.tenant_id AND bs.service_id = s.id AND bs.enabled
        AND pb.published AND b.status = 'active')
    ORDER BY ps.sort_order, s.sort_order, lower(s.name), s.id`);
  return rows;
}
