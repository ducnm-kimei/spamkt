import { Inject, Injectable } from '@nestjs/common';
import {
  maskPhonesInText,
  portalPublicHomeSchema,
  portalPublicManifestSchema,
  type PortalPublicHome,
} from '@spamkt/shared';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { BrandingStorage } from '../../../platform/storage/branding-storage.js';
import { requirePortalAvailable } from '../portal-gate.js';
import * as repo from './portal-public.repository.js';

const text = (value: string | null) => (value === null ? null : maskPhonesInText(value));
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
  home(tenantId: string) {
    return withTenant(tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      const settings = await repo.publicSettings(tx);
      if (!settings) throw new AppException(404, 'PORTAL_UNAVAILABLE');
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
          primaryColor: settings.primary_color,
          showPrices: settings.show_prices,
          logoUrl: await this.readUrl(tenantId, settings.logo_key),
          coverUrl: await this.readUrl(tenantId, settings.cover_key),
        },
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
      const logo = await this.readUrl(tenantId, settings.logo_key);
      const name = maskPhonesInText(settings.display_name);
      const type = settings.logo_key?.endsWith('.png')
        ? 'image/png'
        : settings.logo_key?.endsWith('.jpg')
          ? 'image/jpeg'
          : 'image/webp';
      return portalPublicManifestSchema.parse({
        id: '/khach/',
        start_url: '/khach/',
        scope: '/khach/',
        name,
        short_name: Array.from(name).slice(0, 12).join(''),
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: settings.primary_color,
        icons: logo === null ? [] : [{ src: logo, sizes: '512x512', type, purpose: 'any' }],
      });
    });
  }
}
