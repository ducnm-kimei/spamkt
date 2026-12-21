import { Inject, Injectable } from '@nestjs/common';
import {
  brandIconPath,
  brandShortName,
  maskPhonesInText,
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  portalPublicBranchListSchema,
  portalPublicBranchDetailSchema,
  portalPublicServiceListSchema,
  portalPublicServiceDetailSchema,
  portalPublicPackageListSchema,
  portalPublicPackageSchema,
  portalPublicSlotsQuerySchema,
  portalPublicSlotsSchema,
  portalPublicProductListSchema,
  computeAvailableSlots,
  utcMsToLocal,
  planHasCustomerAppPhase2,
  type PortalPublicHome,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { BrandingStorage } from '../../../platform/storage/branding-storage.js';
import { loadAvailabilityInput } from '../../booking/availability.repository.js';
import { brandIconVersionInTx } from '../../brand/brand-public.service.js';
import { readEffectiveBrandColor } from '../../tenant/brand-color.repository.js';
import { loadStartMode } from '../../booking/tenant-booking.repository.js';
import {
  DEFAULT_SCALARS,
  findSettings,
  listHours,
} from '../../booking/branch-settings.repository.js';
import { requirePortalAvailable } from '../portal-gate.js';
import * as repo from './portal-public.repository.js';

const text = (value: string | null) => (value === null ? null : maskPhonesInText(value));
const nonBlank = (v: string | null) => (v?.trim() ? v : null);
const notFound = () => new AppException(404, 'NOT_FOUND');
const branchDto = (b: Awaited<ReturnType<typeof repo.publishedBranches>>[number]) => ({
  id: b.id,
  name: maskPhonesInText(b.name),
  address: text(b.address),
  publicPhoneE164: b.public_phone_e164,
  zaloUrl: b.zalo_url,
});
type PackageRow = Awaited<ReturnType<typeof repo.publishedPackages>>[number];
@Injectable()
export class PortalPublicService {
  constructor(@Inject(BrandingStorage) private readonly storage: BrandingStorage) {}
  private async readUrl(tenantId: string, key: string | null) {
    if (!key || !this.storage.available) return null;
    try {
      return await this.storage.createPortalReadUrl(tenantId, key);
    } catch {
      return null;
    }
  }
  private async serviceDto(
    tenantId: string,
    s: Awaited<ReturnType<typeof repo.branchServices>>[number],
    showPrices: boolean,
  ) {
    return {
      id: s.id,
      name: maskPhonesInText(s.name),
      category: text(s.category),
      durationMinutes: s.duration_minutes,
      imageUrl: await this.readUrl(tenantId, s.image_key),
      ...(showPrices && s.price_vnd !== null ? { referencePriceVnd: s.price_vnd } : {}),
    };
  }
  home(tenantId: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const plan = await tx.execute<{ features: string[] }>(sql`
        SELECT p.features FROM subscriptions s JOIN plans p ON p.id = s.plan_id
         WHERE s.tenant_id = current_setting('app.tenant_id')::uuid`);
      const settings = await repo.publicSettings(tx);
      if (!settings) throw new AppException(404, 'PORTAL_UNAVAILABLE');
      const brand = await readEffectiveBrandColor(tx);
      const branches = await repo.publishedBranches(tx);
      const services = await repo.publishedServices(tx);
      const groups = new Map<
        string | null,
        PortalPublicHome['serviceGroups'][number]['services']
      >();
      for (const service of services) {
        const category = text(service.category);
        const group = groups.get(category) ?? [];
        group.push({
          id: service.id,
          name: maskPhonesInText(service.name),
          durationMinutes: service.duration_minutes,
          imageUrl: await this.readUrl(tenantId, service.image_key),
          ...(settings.show_prices && service.price_vnd !== null
            ? { referencePriceVnd: service.price_vnd }
            : {}),
        });
        groups.set(category, group);
      }
      const categories = [...groups.keys()].sort((a, b) =>
        a === null ? 1 : b === null ? -1 : a.localeCompare(b, 'vi'),
      );
      return portalPublicHomeSchema.parse({
        spa: {
          displayName: maskPhonesInText(settings.display_name),
          intro: text(settings.intro),
          primaryColor: brand ?? settings.primary_color,
          showPrices: settings.show_prices,
          termsVersion: settings.terms_version,
          logoUrl: await this.readUrl(tenantId, settings.logo_key),
          coverUrl: await this.readUrl(tenantId, settings.cover_key),
        },
        features: { phase2: planHasCustomerAppPhase2(plan.rows[0]?.features ?? []) },
        branches: branches.map((b) => ({
          id: b.id,
          name: maskPhonesInText(b.name),
          address: text(b.address),
        })),
        serviceGroups: categories.map((category) => ({
          category,
          services: groups.get(category)!,
        })),
      });
    });
  }
  manifest(tenantId: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const settings = await repo.publicSettings(tx);
      if (!settings) throw new AppException(404, 'PORTAL_UNAVAILABLE');
      const brand = await readEffectiveBrandColor(tx);
      const iconVersion = await brandIconVersionInTx(tx, tenantId);
      const name = maskPhonesInText(settings.display_name);
      return portalPublicManifestSchema.parse({
        id: '/khach/',
        start_url: '/khach/',
        scope: '/khach/',
        name,
        short_name: brandShortName(name) ?? Array.from(name).slice(0, 12).join(''),
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: brand ?? settings.primary_color,
        icons: [
          {
            src: brandIconPath('icon-192', iconVersion),
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: brandIconPath('icon-512', iconVersion),
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: brandIconPath('icon-512-maskable', iconVersion),
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      });
    });
  }
  branches(tenantId: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      return portalPublicBranchListSchema.parse({
        branches: (await repo.publishedBranches(tx)).map(branchDto),
      });
    });
  }
  branch(tenantId: string, id: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const branch = await repo.publishedBranch(tx, id);
      if (!branch) throw notFound();
      const settings = await repo.publicSettings(tx);
      return portalPublicBranchDetailSchema.parse({
        ...branchDto(branch),
        openingHours: await listHours(tx, branch.id),
        closures: await repo.upcomingClosures(tx, branch.id),
        services: await Promise.all(
          (await repo.branchServices(tx, branch.id)).map((s) =>
            this.serviceDto(tenantId, s, settings!.show_prices),
          ),
        ),
      });
    });
  }
  services(tenantId: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const settings = await repo.publicSettings(tx);
      return portalPublicServiceListSchema.parse({
        services: await Promise.all(
          (await repo.publishedServices(tx)).map((s) =>
            this.serviceDto(tenantId, s, settings!.show_prices),
          ),
        ),
      });
    });
  }
  service(tenantId: string, id: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const service = await repo.publishedService(tx, id);
      if (!service) throw notFound();
      const settings = await repo.publicSettings(tx);
      return portalPublicServiceDetailSchema.parse({
        ...(await this.serviceDto(tenantId, service, settings!.show_prices)),
        publicDescription: text(service.public_description),
        branches: (await repo.serviceBranches(tx, service.id)).map((b) => ({
          id: b.id,
          name: maskPhonesInText(b.name),
        })),
      });
    });
  }
  private async packageDtos(
    tx: Parameters<Parameters<typeof withTenant>[1]>[0],
    tenantId: string,
    rows: PackageRow[],
  ) {
    const settings = await repo.publicSettings(tx);
    const items = await repo.packageItems(
      tx,
      rows.map((r) => r.id),
    );
    return Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        name: maskPhonesInText(r.name),
        description: text(nonBlank(r.public_description) ?? nonBlank(r.description)),
        imageUrl: await this.readUrl(tenantId, r.image_key),
        ...(settings!.show_prices && r.reference_price_vnd !== null
          ? { referencePriceVnd: r.reference_price_vnd }
          : {}),
        items: items
          .filter((i) => i.package_id === r.id)
          .map((i) => ({
            serviceName: maskPhonesInText(i.service_name),
            sessionsIncluded: i.sessions_included,
          })),
      })),
    );
  }
  packages(tenantId: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const rows = await repo.publishedPackages(tx);
      return portalPublicPackageListSchema.parse({
        packages: await this.packageDtos(tx, tenantId, rows),
      });
    });
  }
  packageDetail(tenantId: string, id: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const row = await repo.publishedPackage(tx, id);
      if (!row) throw notFound();
      return portalPublicPackageSchema.parse((await this.packageDtos(tx, tenantId, [row]))[0]);
    });
  }
  products(tenantId: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const settings = await repo.publicSettings(tx);
      return portalPublicProductListSchema.parse({
        products: await Promise.all(
          (await repo.publishedProducts(tx)).map(async (p) => ({
            id: p.id,
            name: maskPhonesInText(p.name),
            category: text(p.category),
            unit: maskPhonesInText(p.unit),
            description: text(nonBlank(p.public_description)),
            imageUrl: await this.readUrl(tenantId, p.image_key),
            ...(settings!.show_prices && p.price_vnd !== null
              ? { referencePriceVnd: p.price_vnd }
              : {}),
          })),
        ),
      });
    });
  }
  slots(tenantId: string, query: unknown) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const parsed = portalPublicSlotsQuerySchema.safeParse(query);
      if (!parsed.success) {
        if (parsed.error.issues.some((issue) => issue.path[0] === 'date'))
          throw new AppException(400, 'BAD_REQUEST');
        throw notFound();
      }
      const { branch: branchId, service: serviceId, date } = parsed.data;
      const branch = await repo.publishedBranch(tx, branchId);
      if (!branch) throw notFound();
      const service = (await repo.branchServices(tx, branch.id)).find(
        (s) => s.id === serviceId.toLowerCase(),
      );
      if (!service) throw notFound();
      const settings = (await findSettings(tx, branch.id, false)) ?? DEFAULT_SCALARS;
      const startMode = await loadStartMode(tx);
      const meta = {
        startMode,
        exactStartAllowed: startMode === 'exact',
        slotStepMinutes: settings.slotStepMinutes,
      };
      const now = await repo.clock(tx);
      const today = utcMsToLocal(now).date;
      const minDate = utcMsToLocal(now + settings.minLeadMinutes * 60000).date;
      const maxDate = new Date(Date.parse(today) + settings.maxAdvanceDays * 86400000)
        .toISOString()
        .slice(0, 10);
      if (date < minDate || date > maxDate)
        return portalPublicSlotsSchema.parse({ slots: [], ...meta });
      return portalPublicSlotsSchema.parse({
        slots: computeAvailableSlots(
          await loadAvailabilityInput(tx, { branchId: branch.id, serviceId: service.id, date }),
        ).map((s) => ({
          startsAt: new Date(s.startsAt).toISOString(),
          endsAt: new Date(s.endsAt).toISOString(),
        })),
        ...meta,
      });
    });
  }
}
