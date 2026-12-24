// Public brand routes (S23-02c): what an anonymous client of a host learns about its spa: display
// name, brand colour and an icon. The tenant comes only from the Host (the caller passes it); no
// tenant id, slug, status or storage detail leaves this service. Unknown host: the spamkt default.
import { Inject, Injectable } from '@nestjs/common';
import {
  type BrandIconName,
  type BrandInfo,
  brandDisplayName,
  brandInfoSchema,
  brandInitial,
  maskPhonesInText,
} from '@spamkt/shared';
import { withTenant, type Tx } from '../../platform/db/index.js';
import { BrandingStorage } from '../../platform/storage/branding-storage.js';
import { readEffectiveBrandColor } from '../tenant/brand-color.repository.js';
import { storedLogoState } from '../tenant/brand-icons.js';
import {
  DEFAULT_BRAND_HEX,
  DEFAULT_ICON_VERSION,
  initialIconVersion,
  renderDefaultIcon,
  renderInitialIcon,
} from '../tenant/brand-initial-icon.js';
import { findBrandRow } from './brand-public.repository.js';

interface Resolved {
  name: string | null;
  brandColor: string | null;
  source: 'default' | 'logo' | 'initial';
  version: string;
  letter: string | null;
  colour: string;
}

const DEFAULT: Resolved = {
  name: null,
  brandColor: null,
  source: 'default',
  version: DEFAULT_ICON_VERSION,
  letter: null,
  colour: DEFAULT_BRAND_HEX,
};

type BrandRow = NonNullable<Awaited<ReturnType<typeof findBrandRow>>>;

function resolveRow(found: { row: BrandRow; color: string | null }): Resolved {
  const name = brandDisplayName(maskPhonesInText(found.row.name));
  if (name === null) return DEFAULT;
  const colour = found.color ?? DEFAULT_BRAND_HEX;
  const letter = brandInitial(name);
  const logo = found.row.status === 'active' ? storedLogoState(found.row.settings) : {};
  const base = { name, brandColor: found.color, letter, colour };
  if (logo.logoKey !== undefined && logo.iconVersion !== undefined)
    return { ...base, source: 'logo', version: logo.iconVersion };
  if (letter !== null)
    return { ...base, source: 'initial', version: initialIconVersion(letter, colour) };
  return { ...base, source: 'default', version: DEFAULT_ICON_VERSION };
}

/**
 * The icon version `/brand/icon/:name` serves for `tenantId`, read inside an already-open tenant
 * transaction (used by the portal manifest so its icon URLs match the immutable cache key).
 */
export async function brandIconVersionInTx(tx: Tx, tenantId: string): Promise<string | null> {
  const row = await findBrandRow(tx, tenantId);
  if (row === undefined) return null;
  const resolved = resolveRow({ row, color: await readEffectiveBrandColor(tx) });
  return resolved.name === null ? null : resolved.version;
}

@Injectable()
export class BrandPublicService {
  constructor(@Inject(BrandingStorage) private readonly storage: BrandingStorage) {}

  async info(tenantId?: string): Promise<BrandInfo> {
    const r = await this.resolve(tenantId);
    return brandInfoSchema.parse({
      name: r.name,
      brandColor: r.brandColor,
      iconVersion: r.name === null ? null : r.version,
    });
  }

  /** The icon `name` and the version of the bytes actually served (never a stale or other set). */
  async icon(
    tenantId: string | undefined,
    name: BrandIconName,
  ): Promise<{ version: string; bytes: Uint8Array }> {
    const r = await this.resolve(tenantId);
    if (r.source === 'logo' && tenantId !== undefined && this.storage.available) {
      let stored: Awaited<ReturnType<BrandingStorage['readIconBytes']>>;
      try {
        stored = await this.storage.readIconBytes(tenantId, r.version, name);
      } catch {
        stored = undefined;
      }
      if (stored instanceof Uint8Array) return { version: r.version, bytes: stored };
    }
    // Initial source, or a logo whose object is gone: the letter on the brand colour.
    if (r.letter !== null && r.source !== 'default')
      return {
        version: initialIconVersion(r.letter, r.colour),
        bytes: await renderInitialIcon(name, r.letter, r.colour),
      };
    return { version: DEFAULT_ICON_VERSION, bytes: await renderDefaultIcon(name) };
  }

  private async resolve(tenantId?: string): Promise<Resolved> {
    if (tenantId === undefined) return DEFAULT;
    const found = await withTenant(tenantId, async (tx) => {
      const row = await findBrandRow(tx, tenantId);
      return row === undefined ? undefined : { row, color: await readEffectiveBrandColor(tx) };
    });
    if (found === undefined) return DEFAULT;
    return resolveRow(found);
  }
}
