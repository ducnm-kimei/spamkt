// All calls run inside the caller's withTenant; RLS isolates reads and version-checked writes.
import type {
  PortalBranchPublication,
  PortalPackagePublication,
  PortalProductPublication,
  PortalServicePublication,
  PortalSettingsBody,
  PortalAssetKind,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { branches, channelAccounts } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { isUuid } from '../booking/booking-access.js';
import { scopedWhere, type ScopeAccess, type ScopedResource } from '../rbac/scope-sql.js';

export const PORTAL_BRANCH_RESOURCE: ScopedResource = { branchId: branches.id };
export type SettingsValues = Omit<PortalSettingsBody, 'version'> & {
  logoKey: string | null;
  coverKey: string | null;
};
export type SettingsRow = SettingsValues & { version: number };
type BranchValues = Pick<
  PortalBranchPublication,
  'published' | 'publicPhoneE164' | 'zaloUrl' | 'sortOrder'
>;
type ServiceValues = Pick<
  PortalServicePublication,
  'published' | 'publicDescription' | 'sortOrder'
>;
type PackageValues = Pick<
  PortalPackagePublication,
  'published' | 'publicDescription' | 'sortOrder'
>;
type PackageRow = PortalPackagePublication;
type ProductValues = Pick<
  PortalProductPublication,
  'published' | 'publicDescription' | 'sortOrder'
>;
type ProductRow = PortalProductPublication;
type ServiceRow = PortalServicePublication & { description: string | null };
type Sender = Pick<typeof channelAccounts.$inferSelect, 'kind' | 'lifecycle' | 'sessionState'>;
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
const SETTINGS = sql`enabled, display_name AS "displayName", intro, primary_color AS "primaryColor",
  logo_key AS "logoKey", cover_key AS "coverKey", show_prices AS "showPrices",
  sender_channel_account_id AS "senderChannelAccountId", visit_reminder_text AS "visitReminderText",
  consent_text_version AS "consentTextVersion", terms_version AS "termsVersion",
  clinical_default_photos_visible AS "clinicalDefaultPhotosVisible",
  clinical_default_notes_visible AS "clinicalDefaultNotesVisible", version`;

export async function findSettings(tx: Tx, lock: boolean) {
  return (
    await rowsOf<SettingsRow>(
      tx,
      sql`SELECT ${SETTINGS} FROM portal_settings ${lock ? sql`FOR UPDATE` : sql``}`,
    )
  )[0];
}
export async function setAssetKey(
  tx: Tx,
  kind: PortalAssetKind,
  key: string | null,
  expectedVersion: number,
  userId: string,
) {
  const current = await findSettings(tx, true);
  if (!current || current.version !== expectedVersion) return undefined;
  const column = kind === 'logo' ? sql`logo_key` : sql`cover_key`;
  const saved = (
    await rowsOf<{ version: number }>(
      tx,
      sql`UPDATE portal_settings SET
    ${column} = ${key}, version = version + 1, updated_by = ${userId}::uuid, updated_at = now()
    WHERE version = ${expectedVersion} RETURNING version`,
    )
  )[0];
  return (
    saved && {
      version: saved.version,
      previousKey: kind === 'logo' ? current.logoKey : current.coverKey,
    }
  );
}
export async function insertSettings(tx: Tx, v: SettingsValues, userId: string) {
  return (
    await rowsOf<SettingsRow>(
      tx,
      sql`INSERT INTO portal_settings
    (tenant_id, enabled, display_name, intro, primary_color, logo_key, cover_key, show_prices,
      sender_channel_account_id, visit_reminder_text, consent_text_version, terms_version,
      clinical_default_photos_visible, clinical_default_notes_visible, updated_by)
    VALUES (current_setting('app.tenant_id')::uuid, ${v.enabled}, ${v.displayName}, ${v.intro},
      ${v.primaryColor}, ${v.logoKey}, ${v.coverKey}, ${v.showPrices}, ${v.senderChannelAccountId}::uuid,
      ${v.visitReminderText}, ${v.consentTextVersion}, ${v.termsVersion},
      ${v.clinicalDefaultPhotosVisible}, ${v.clinicalDefaultNotesVisible}, ${userId}::uuid)
    ON CONFLICT (tenant_id) DO NOTHING RETURNING ${SETTINGS}`,
    )
  )[0];
}
export async function updateSettings(
  tx: Tx,
  v: SettingsValues,
  expectedVersion: number,
  userId: string,
) {
  return (
    await rowsOf<SettingsRow>(
      tx,
      sql`UPDATE portal_settings SET
    enabled = ${v.enabled}, display_name = ${v.displayName}, intro = ${v.intro}, primary_color = ${v.primaryColor},
    logo_key = ${v.logoKey}, cover_key = ${v.coverKey}, show_prices = ${v.showPrices},
    sender_channel_account_id = ${v.senderChannelAccountId}::uuid, visit_reminder_text = ${v.visitReminderText},
    consent_text_version = ${v.consentTextVersion}, terms_version = ${v.termsVersion},
    clinical_default_photos_visible = ${v.clinicalDefaultPhotosVisible},
    clinical_default_notes_visible = ${v.clinicalDefaultNotesVisible},
    version = version + 1, updated_by = ${userId}::uuid, updated_at = now()
    WHERE version = ${expectedVersion} RETURNING ${SETTINGS}`,
    )
  )[0];
}

const BRANCH = sql`branches.id AS "branchId", branches.name,
  coalesce(pb.version, 0) AS version, coalesce(pb.published, false) AS published,
  pb.public_phone_e164 AS "publicPhoneE164", pb.zalo_url AS "zaloUrl", coalesce(pb.sort_order, 0) AS "sortOrder"`;
const BRANCH_FROM = sql`FROM branches LEFT JOIN portal_branches pb
  ON pb.tenant_id = branches.tenant_id AND pb.branch_id = branches.id`;
export function listBranches(tx: Tx, access: ScopeAccess) {
  return rowsOf<PortalBranchPublication>(
    tx,
    sql`SELECT ${BRANCH} ${BRANCH_FROM}
    WHERE ${scopedWhere(PORTAL_BRANCH_RESOURCE, access, sql`branches.status = 'active'`)}
    ORDER BY coalesce(pb.sort_order, 0), lower(branches.name), branches.id`,
  );
}
export async function findBranch(tx: Tx, access: ScopeAccess, branchId: string, lock: boolean) {
  if (!isUuid(branchId)) return undefined;
  // Lock the non-null parent: works even on a first publication, unlike locking the outer join.
  // NO KEY UPDATE serializes publication writers without blocking foreign-key KEY SHARE locks.
  return (
    await rowsOf<PortalBranchPublication>(
      tx,
      sql`SELECT ${BRANCH} ${BRANCH_FROM}
    WHERE ${scopedWhere(PORTAL_BRANCH_RESOURCE, access, sql`branches.status = 'active'`, sql`branches.id = ${branchId}::uuid`)}
    ${lock ? sql`FOR NO KEY UPDATE OF branches` : sql``}`,
    )
  )[0];
}
const BRANCH_SAVED = sql`branch_id AS "branchId", version, published,
  public_phone_e164 AS "publicPhoneE164", zalo_url AS "zaloUrl", sort_order AS "sortOrder"`;
export async function upsertBranch(
  tx: Tx,
  branchId: string,
  v: BranchValues,
  expectedVersion: number,
  userId: string,
) {
  return (
    await rowsOf<BranchValues & { branchId: string; version: number }>(
      tx,
      expectedVersion === 0
        ? sql`INSERT INTO portal_branches (tenant_id, branch_id, published, public_phone_e164, zalo_url, sort_order, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${branchId}::uuid, ${v.published}, ${v.publicPhoneE164}, ${v.zaloUrl}, ${v.sortOrder}, ${userId}::uuid)
      ON CONFLICT (tenant_id, branch_id) DO NOTHING RETURNING ${BRANCH_SAVED}`
        : sql`UPDATE portal_branches SET published = ${v.published}, public_phone_e164 = ${v.publicPhoneE164},
      zalo_url = ${v.zaloUrl}, sort_order = ${v.sortOrder}, version = version + 1,
      updated_by = ${userId}::uuid, updated_at = now()
      WHERE branch_id = ${branchId}::uuid AND version = ${expectedVersion} RETURNING ${BRANCH_SAVED}`,
    )
  )[0];
}

const SERVICE = sql`services.id AS "serviceId", services.name, services.category, services.description,
  coalesce(ps.version, 0) AS version, coalesce(ps.published, false) AS published,
  ps.public_description AS "publicDescription", coalesce(ps.sort_order, 0) AS "sortOrder"`;
const SERVICE_FROM = sql`FROM services LEFT JOIN portal_services ps
  ON ps.tenant_id = services.tenant_id AND ps.service_id = services.id`;
export function listServices(tx: Tx) {
  return rowsOf<ServiceRow>(
    tx,
    sql`SELECT ${SERVICE} ${SERVICE_FROM} WHERE services.status = 'active'
    ORDER BY coalesce(ps.sort_order, 0), lower(services.name), services.id`,
  );
}
export async function findService(tx: Tx, serviceId: string) {
  if (!isUuid(serviceId)) return undefined;
  return (
    await rowsOf<ServiceRow>(
      tx,
      sql`SELECT ${SERVICE} ${SERVICE_FROM}
    WHERE services.status = 'active' AND services.id = ${serviceId}::uuid`,
    )
  )[0];
}
const SERVICE_SAVED = sql`service_id AS "serviceId", version, published,
  public_description AS "publicDescription", sort_order AS "sortOrder"`;
export async function upsertService(
  tx: Tx,
  serviceId: string,
  v: ServiceValues,
  expectedVersion: number,
  userId: string,
) {
  return (
    await rowsOf<ServiceValues & { serviceId: string; version: number }>(
      tx,
      expectedVersion === 0
        ? sql`INSERT INTO portal_services (tenant_id, service_id, published, public_description, sort_order, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${serviceId}::uuid, ${v.published}, ${v.publicDescription}, ${v.sortOrder}, ${userId}::uuid)
      ON CONFLICT (tenant_id, service_id) DO NOTHING RETURNING ${SERVICE_SAVED}`
        : sql`UPDATE portal_services SET published = ${v.published}, public_description = ${v.publicDescription},
      sort_order = ${v.sortOrder}, version = version + 1, updated_by = ${userId}::uuid, updated_at = now()
      WHERE service_id = ${serviceId}::uuid AND version = ${expectedVersion} RETURNING ${SERVICE_SAVED}`,
    )
  )[0];
}
const PACKAGE = sql`p.id AS "packageId", p.name,
  (SELECT count(*)::int FROM service_package_items i
    WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id) AS "itemCount",
  EXISTS (SELECT 1 FROM service_package_items i
    JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
    WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id AND s.status <> 'active') AS "blockedByArchivedService",
  coalesce(pp.version, 0) AS version, coalesce(pp.published, false) AS published,
  pp.public_description AS "publicDescription", coalesce(pp.sort_order, 0) AS "sortOrder"`;
const PACKAGE_FROM = sql`FROM service_packages p LEFT JOIN portal_packages pp
  ON pp.tenant_id = p.tenant_id AND pp.package_id = p.id`;
export function listPackages(tx: Tx) {
  return rowsOf<PackageRow>(
    tx,
    sql`SELECT ${PACKAGE} ${PACKAGE_FROM} WHERE p.status = 'active'
    ORDER BY coalesce(pp.sort_order, 0), lower(p.name), p.id`,
  );
}
export async function findPackage(tx: Tx, packageId: string) {
  if (!isUuid(packageId)) return undefined;
  return (
    await rowsOf<PackageRow>(
      tx,
      sql`SELECT ${PACKAGE} ${PACKAGE_FROM}
    WHERE p.status = 'active' AND p.id = ${packageId}::uuid`,
    )
  )[0];
}
const PACKAGE_SAVED = sql`package_id AS "packageId", version, published,
  public_description AS "publicDescription", sort_order AS "sortOrder"`;
export async function upsertPackage(
  tx: Tx,
  packageId: string,
  v: PackageValues,
  expectedVersion: number,
  userId: string,
) {
  return (
    await rowsOf<PackageValues & { packageId: string; version: number }>(
      tx,
      expectedVersion === 0
        ? sql`INSERT INTO portal_packages (tenant_id, package_id, published, public_description, sort_order, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${packageId}::uuid, ${v.published}, ${v.publicDescription}, ${v.sortOrder}, ${userId}::uuid)
      ON CONFLICT (tenant_id, package_id) DO NOTHING RETURNING ${PACKAGE_SAVED}`
        : sql`UPDATE portal_packages SET published = ${v.published}, public_description = ${v.publicDescription},
      sort_order = ${v.sortOrder}, version = version + 1, updated_by = ${userId}::uuid, updated_at = now()
      WHERE package_id = ${packageId}::uuid AND version = ${expectedVersion} RETURNING ${PACKAGE_SAVED}`,
    )
  )[0];
}
const PRODUCT = sql`p.id AS "productId", p.name, p.category,
  coalesce(pp.version, 0) AS version, coalesce(pp.published, false) AS published,
  pp.public_description AS "publicDescription", coalesce(pp.sort_order, 0) AS "sortOrder"`;
const PRODUCT_FROM = sql`FROM products p LEFT JOIN portal_products pp
  ON pp.tenant_id = p.tenant_id AND pp.product_id = p.id`;
const SELLABLE = sql`p.status = 'active' AND p.kind = 'retail'`;
export function listProducts(tx: Tx) {
  return rowsOf<ProductRow>(
    tx,
    sql`SELECT ${PRODUCT} ${PRODUCT_FROM} WHERE ${SELLABLE}
    ORDER BY coalesce(pp.sort_order, 0), lower(p.name), p.id`,
  );
}
export async function findProduct(tx: Tx, productId: string) {
  if (!isUuid(productId)) return undefined;
  return (
    await rowsOf<ProductRow>(
      tx,
      sql`SELECT ${PRODUCT} ${PRODUCT_FROM} WHERE ${SELLABLE} AND p.id = ${productId}::uuid`,
    )
  )[0];
}
const PRODUCT_SAVED = sql`product_id AS "productId", version, published,
  public_description AS "publicDescription", sort_order AS "sortOrder"`;
export async function upsertProduct(
  tx: Tx,
  productId: string,
  v: ProductValues,
  expectedVersion: number,
  userId: string,
) {
  return (
    await rowsOf<ProductValues & { productId: string; version: number }>(
      tx,
      expectedVersion === 0
        ? sql`INSERT INTO portal_products (tenant_id, product_id, published, public_description, sort_order, updated_by)
      VALUES (current_setting('app.tenant_id')::uuid, ${productId}::uuid, ${v.published}, ${v.publicDescription}, ${v.sortOrder}, ${userId}::uuid)
      ON CONFLICT (tenant_id, product_id) DO NOTHING RETURNING ${PRODUCT_SAVED}`
        : sql`UPDATE portal_products SET published = ${v.published}, public_description = ${v.publicDescription},
      sort_order = ${v.sortOrder}, version = version + 1, updated_by = ${userId}::uuid, updated_at = now()
      WHERE product_id = ${productId}::uuid AND version = ${expectedVersion} RETURNING ${PRODUCT_SAVED}`,
    )
  )[0];
}
export async function findSender(tx: Tx, id: string) {
  if (!isUuid(id)) return undefined;
  // Never lock channel_accounts: inbound processing has its own lock order.
  return (
    await rowsOf<Sender>(
      tx,
      sql`SELECT kind, lifecycle, session_state AS "sessionState"
    FROM channel_accounts WHERE id = ${id}::uuid`,
    )
  )[0];
}
