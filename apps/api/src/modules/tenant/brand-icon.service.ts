// Icon-set upkeep for the tenant logo (S23-01b): the sweep of unreferenced branding objects and the
// colour refresh (the opaque icons sit on the brand colour, so a colour change renders a new set).
// Both are best effort and never throw: the caller's change is already committed when they run.
import { Inject, Injectable } from '@nestjs/common';
import { withTenant } from '../../platform/db/index.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { readEffectiveBrandColor } from './brand-color.repository.js';
import { iconVersionOf, renderIconSet, storedLogoState } from './brand-icons.js';
import { findTenantProfile, lockTenantProfile, setTenantLogoIcons } from './tenant.repository.js';

/** An object younger than this may belong to an attach that has not committed yet. */
export const SWEEP_GRACE_MS = 15 * 60 * 1000;

@Injectable()
export class BrandIconService {
  constructor(@Inject(BrandingStorage) private readonly storage: BrandingStorage) {}

  /**
   * Deletes the tenant's branding objects older than `olderThan` that the settings do not reference
   * (not the logo, nothing under the stored icon version). Settings are read BEFORE the listing, so
   * an object written after the read is never judged against a stale state.
   */
  async sweep(
    tenantId: string,
    olderThan: Date = new Date(Date.now() - SWEEP_GRACE_MS),
  ): Promise<void> {
    try {
      if (!this.storage.available) return;
      const row = await withTenant(tenantId, (tx) => findTenantProfile(tx, tenantId));
      if (row === undefined) return;
      const state = storedLogoState(row.settings);
      const keep =
        state.iconVersion === undefined
          ? undefined
          : this.storage.iconPrefix(tenantId, state.iconVersion);
      for (const entry of await this.storage.listBranding(tenantId)) {
        if (entry.lastModified > olderThan) continue;
        if (entry.key === state.logoKey) continue;
        if (keep !== undefined && entry.key.startsWith(keep)) continue;
        await this.storage.deleteLogo(tenantId, entry.key);
      }
    } catch {
      // best effort: the next attach, remove or colour change sweeps again
    }
  }

  /**
   * Renders the set for the stored logo and the current colour and stores its version, only when
   * nothing changed meanwhile (compare-and-set under the tenant row lock); the losing side removes
   * the set it wrote. A tenant without a logo, a legacy or unreadable logo: nothing happens.
   */
  async refresh(tenantId: string): Promise<void> {
    try {
      if (!this.storage.available) return;
      const read = await withTenant(tenantId, async (tx) => {
        const row = await findTenantProfile(tx, tenantId);
        return row === undefined
          ? undefined
          : { state: storedLogoState(row.settings), brand: await readEffectiveBrandColor(tx) };
      });
      const logoKey = read?.state.logoKey;
      if (read === undefined || logoKey === undefined) return;
      const { state, brand } = read;
      const bytes = await this.storage.readLogoBytes(tenantId, logoKey);
      if (bytes === undefined || bytes === 'too_large') return;
      const set = await renderIconSet(bytes, brand);
      if (set === null) return;
      const version = iconVersionOf(bytes, set.background, logoKey);
      if (version === state.iconVersion) return;
      await this.storage.putIconSet(tenantId, version, set.files);
      const outcome = await withTenant(tenantId, async (tx) => {
        const row = await lockTenantProfile(tx, tenantId);
        const now: ReturnType<typeof storedLogoState> =
          row === undefined ? {} : storedLogoState(row.settings);
        if (
          row === undefined ||
          now.logoKey !== logoKey ||
          now.iconVersion !== state.iconVersion ||
          (await readEffectiveBrandColor(tx)) !== brand
        ) {
          return { won: false, stored: now.iconVersion };
        }
        await setTenantLogoIcons(tx, tenantId, version);
        return { won: true, stored: version };
      });
      if (outcome.won) {
        if (state.iconVersion !== undefined)
          await this.storage.deleteIconSet(tenantId, state.iconVersion);
      } else if (outcome.stored !== version) {
        await this.storage.deleteIconSet(tenantId, version);
      }
    } catch {
      // best effort: a later colour change or attach renders again
    }
  }
}
