import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { isUuid } from '../../booking/booking-access.js';

export async function publicSettings(tx: Tx) {
  const { rows } = await tx.execute<{
    display_name: string;
    intro: string | null;
    primary_color: string;
    show_prices: boolean;
    terms_version: string | null;
    logo_key: string | null;
    cover_key: string | null;
  }>(
    sql`SELECT display_name, intro, primary_color, show_prices, terms_version, logo_key, cover_key FROM portal_settings`,
  );
  return rows[0];
}
export async function publishedBranches(tx: Tx, id?: string) {
  if (id !== undefined && !isUuid(id)) return [];
  const { rows } = await tx.execute<{
    id: string;
    name: string;
    address: string | null;
    public_phone_e164: string | null;
    zalo_url: string | null;
  }>(sql`
    SELECT b.id, b.name, b.address, pb.public_phone_e164, pb.zalo_url FROM portal_branches pb
    JOIN branches b ON b.tenant_id = pb.tenant_id AND b.id = pb.branch_id
    WHERE pb.published AND b.status = 'active'
      ${id === undefined ? sql`` : sql`AND b.id = ${id.toLowerCase()}::uuid`}
    ORDER BY pb.sort_order, lower(b.name), b.id`);
  return rows;
}
export async function publishedServices(tx: Tx, id?: string) {
  if (id !== undefined && !isUuid(id)) return [];
  const { rows } = await tx.execute<{
    id: string;
    name: string;
    category: string | null;
    duration_minutes: number;
    price_vnd: number | null;
    public_description: string | null;
    image_key: string | null;
  }>(sql`SELECT s.id, s.name, s.category, s.duration_minutes, s.price_vnd, ps.public_description, s.image_key FROM portal_services ps
    JOIN services s ON s.tenant_id = ps.tenant_id AND s.id = ps.service_id
    WHERE ps.published AND s.status = 'active' AND EXISTS (
      SELECT 1 FROM branch_services bs
      JOIN portal_branches pb ON pb.tenant_id = bs.tenant_id AND pb.branch_id = bs.branch_id
      JOIN branches b ON b.tenant_id = pb.tenant_id AND b.id = pb.branch_id
      WHERE bs.tenant_id = s.tenant_id AND bs.service_id = s.id AND bs.enabled
        AND pb.published AND b.status = 'active')
    ${id === undefined ? sql`` : sql`AND s.id = ${id.toLowerCase()}::uuid`}
    ORDER BY ps.sort_order, s.sort_order, lower(s.name), s.id`);
  return rows;
}

const PUBLISHED_PACKAGE_SELECT = sql`SELECT p.id, p.name, p.description, pp.public_description, p.image_key,
  p.reference_price_vnd::float8 AS reference_price_vnd
  FROM portal_packages pp JOIN service_packages p ON p.tenant_id = pp.tenant_id AND p.id = pp.package_id
  WHERE pp.published AND p.status = 'active'
    AND EXISTS (SELECT 1 FROM service_package_items i WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id)
    AND NOT EXISTS (SELECT 1 FROM service_package_items i
      JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
      WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id AND s.status <> 'active')`;
export async function publishedPackages(tx: Tx, id?: string) {
  if (id !== undefined && !isUuid(id)) return [];
  const { rows } = await tx.execute<{
    id: string;
    name: string;
    description: string | null;
    public_description: string | null;
    image_key: string | null;
    reference_price_vnd: number | null;
  }>(sql`${PUBLISHED_PACKAGE_SELECT}
    ${id === undefined ? sql`` : sql`AND p.id = ${id.toLowerCase()}::uuid`}
    ORDER BY pp.sort_order, lower(p.name), p.id`);
  return rows;
}
export async function publishedPackage(tx: Tx, id: string) {
  if (!isUuid(id)) return undefined;
  return (await publishedPackages(tx, id.toLowerCase()))[0];
}
export async function packageItems(tx: Tx, ids: string[]) {
  if (ids.length === 0) return [];
  const pkgIds = sql.param(ids);
  const { rows } = await tx.execute<{
    package_id: string;
    service_name: string;
    sessions_included: number;
  }>(sql`SELECT i.package_id, s.name AS service_name, i.sessions_included
    FROM service_package_items i
    JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
    WHERE i.package_id = ANY(${pkgIds}::uuid[])
    ORDER BY i.package_id, lower(s.name), s.id`);
  return rows;
}

export async function publishedProducts(tx: Tx) {
  const { rows } = await tx.execute<{
    id: string;
    name: string;
    category: string | null;
    unit: string;
    public_description: string | null;
    price_vnd: number | null;
    image_key: string | null;
  }>(sql`SELECT p.id, p.name, p.category, p.base_unit AS unit, pp.public_description,
    p.sale_price_vnd::float8 AS price_vnd, p.image_key
    FROM portal_products pp
    JOIN products p ON p.tenant_id = pp.tenant_id AND p.id = pp.product_id
    WHERE pp.published AND p.status = 'active' AND p.kind = 'retail'
    ORDER BY pp.sort_order, lower(p.name), p.id`);
  return rows;
}

export async function publishedBranch(tx: Tx, id: string) {
  if (!isUuid(id)) return undefined;
  return (await publishedBranches(tx, id.toLowerCase()))[0];
}
export async function publishedService(tx: Tx, id: string) {
  if (!isUuid(id)) return undefined;
  return (await publishedServices(tx, id.toLowerCase()))[0];
}
export async function branchServices(tx: Tx, branchId: string) {
  if (!isUuid(branchId)) return [];
  const { rows } = await tx.execute<{
    id: string;
    name: string;
    category: string | null;
    duration_minutes: number;
    price_vnd: number | null;
    image_key: string | null;
  }>(sql`SELECT s.id, s.name, s.category,
    coalesce(bs.duration_minutes, s.duration_minutes) AS duration_minutes, s.price_vnd, s.image_key
    FROM branch_services bs
    JOIN services s ON s.tenant_id = bs.tenant_id AND s.id = bs.service_id
    JOIN portal_services ps ON ps.tenant_id = s.tenant_id AND ps.service_id = s.id
    WHERE bs.branch_id = ${branchId.toLowerCase()}::uuid AND bs.enabled
      AND ps.published AND s.status = 'active'
    ORDER BY ps.sort_order, s.sort_order, lower(s.name), s.id`);
  return rows;
}
export async function serviceBranches(tx: Tx, id: string) {
  if (!isUuid(id)) return [];
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`
    SELECT b.id, b.name FROM branch_services bs
    JOIN portal_branches pb ON pb.tenant_id = bs.tenant_id AND pb.branch_id = bs.branch_id
    JOIN branches b ON b.tenant_id = pb.tenant_id AND b.id = pb.branch_id
    WHERE bs.service_id = ${id.toLowerCase()}::uuid AND bs.enabled AND pb.published AND b.status = 'active'
    ORDER BY pb.sort_order, lower(b.name), b.id`);
  return rows;
}
export async function upcomingClosures(tx: Tx, branchId: string) {
  if (!isUuid(branchId)) return [];
  const { rows } = await tx.execute<{ date: string }>(sql`
    SELECT to_char(closed_on, 'YYYY-MM-DD') AS date FROM branch_closures
    WHERE branch_id = ${branchId.toLowerCase()}::uuid
      AND closed_on BETWEEN (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
        AND (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30
    ORDER BY closed_on`);
  return rows;
}
export async function clock(tx: Tx) {
  const { rows } = await tx.execute<{ now: number }>(sql`
    SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`);
  return rows[0]!.now;
}
