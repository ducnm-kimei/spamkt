// Tenant logo flow (S1-12f). The upload slot is a presigned POST for a server-chosen key; the file goes
// straight to the object store, so the server only trusts what it reads back: association checks the
// upload key shape under the caller's tenant, then copies the object server-side to a fresh key the
// client cannot write to and verifies the COPY (size, png/jpeg/webp magic bytes, never the declared
// Content-Type) BEFORE that key is stored; the upload key is never associated and is deleted. Store and audit (settingKeys only, no
// key or URL) share one transaction; the previous object is removed best effort after commit. A bad
// object is deleted (unless it is the logo in use) and nothing is associated. Reads are signed
// short-lived URLs forced to the verified type as an attachment (TenantService.profile).
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  BRANDING_ERROR_CODES,
  type LogoUploadRequest,
  type LogoUploadResponse,
  type TenantProfileResponse,
} from '@spamkt/shared';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import {
  BrandingKeyError,
  BrandingStorage,
  detectLogoContentType,
  LOGO_MAX_BYTES,
} from '../../platform/storage/branding-storage.js';
import { readEffectiveBrandColor } from './brand-color.repository.js';
import { BrandIconService } from './brand-icon.service.js';
import { iconVersionOf, renderIconSet, storedLogoState } from './brand-icons.js';
import { lockTenantProfile, setTenantLogo } from './tenant.repository.js';
import { TenantService } from './tenant.service.js';

type Actor = { tenantId: string; userId: string };
const invalid = () => new AppException(400, BRANDING_ERROR_CODES.LOGO_INVALID);
const notUploaded = () => new AppException(409, BRANDING_ERROR_CODES.LOGO_NOT_UPLOADED);

@Injectable()
export class BrandingService {
  constructor(
    @Inject(BrandingStorage) private readonly storage: BrandingStorage,
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(BrandIconService) private readonly icons: BrandIconService,
  ) {}

  async createUpload(tenantId: string, input: LogoUploadRequest): Promise<LogoUploadResponse> {
    const upload = await this.storage.createLogoUpload(tenantId, input.contentType);
    return {
      url: upload.url,
      fields: { ...upload.fields },
      key: upload.key,
      expiresAt: upload.expiresAt.toISOString(),
    };
  }

  async associate(
    actor: Actor,
    key: string,
    context?: AuditContext,
  ): Promise<TenantProfileResponse> {
    const upload = key;
    try {
      this.storage.assertUploadKey(actor.tenantId, upload);
    } catch (error) {
      if (error instanceof BrandingKeyError) throw invalid();
      throw error;
    }
    const bad = async (copy?: string): Promise<never> => {
      if (copy !== undefined) await this.storage.deleteLogo(actor.tenantId, copy);
      await this.storage.deleteLogo(actor.tenantId, upload);
      throw invalid();
    };
    // 1. Look at the upload only to pick the type; its bytes are not trusted after this point.
    const head = await this.storage.headLogo(actor.tenantId, upload);
    if (head === undefined) throw notUploaded();
    if (head.size < 1 || head.size > LOGO_MAX_BYTES) return bad();
    const prefix = await this.storage.readLogoPrefix(actor.tenantId, upload);
    if (prefix === undefined) throw notUploaded();
    const type = detectLogoContentType(prefix);
    if (type === undefined) return bad();
    // 2. Copy to a server-chosen key the client cannot write to, then verify the COPY.
    const copy = await this.storage.copyUploadToLogo(actor.tenantId, upload, type);
    if (copy === undefined) throw notUploaded();
    const copyHead = await this.storage.headLogo(actor.tenantId, copy);
    const copyPrefix = await this.storage.readLogoPrefix(actor.tenantId, copy);
    if (
      copyHead === undefined ||
      copyPrefix === undefined ||
      copyHead.size < 1 ||
      copyHead.size > LOGO_MAX_BYTES ||
      detectLogoContentType(copyPrefix) !== type
    ) {
      return bad(copy);
    }
    // 3. Render the icon set from the verified copy and the current colour, and store it BEFORE the
    // commit: a failure here leaves settings and the previous logo and set untouched.
    const bytes = await this.storage.readLogoBytes(actor.tenantId, copy);
    if (bytes === undefined || bytes === 'too_large') return bad(copy);
    const brand = await withTenant(actor.tenantId, (tx) => readEffectiveBrandColor(tx));
    const set = await renderIconSet(bytes, brand);
    if (set === null) return bad(copy);
    const version = iconVersionOf(bytes, set.background, copy);
    try {
      await this.storage.putIconSet(actor.tenantId, version, set.files);
    } catch (error) {
      await this.storage.deleteLogo(actor.tenantId, copy);
      throw error;
    }
    let committed: { previous: { logoKey?: string; iconVersion?: string }; stale: boolean };
    try {
      committed = await withTenant(actor.tenantId, async (tx) => {
        const previous = storedLogoState(await this.settingsOf(tx, actor.tenantId));
        await setTenantLogo(tx, actor.tenantId, {
          key: copy,
          contentType: type,
          iconVersion: version,
        });
        await this.auditLogo(tx, actor, context);
        // The colour may have changed since it was read: the set is then refreshed after the commit.
        return { previous, stale: (await readEffectiveBrandColor(tx)) !== brand };
      });
    } catch (error) {
      await this.storage.deleteLogo(actor.tenantId, copy);
      await this.storage.deleteIconSet(actor.tenantId, version);
      throw error;
    }
    await this.storage.deleteLogo(actor.tenantId, upload);
    await this.dropStored(actor.tenantId, committed.previous);
    if (committed.stale) await this.icons.refresh(actor.tenantId);
    await this.icons.sweep(actor.tenantId);
    return this.tenant.profile(actor.tenantId, set.warnings);
  }

  async remove(actor: Actor, context?: AuditContext): Promise<TenantProfileResponse> {
    const previous = await withTenant(actor.tenantId, async (tx) => {
      const current = storedLogoState(await this.settingsOf(tx, actor.tenantId));
      if (current.logoKey === undefined && current.iconVersion === undefined) return undefined;
      await setTenantLogo(tx, actor.tenantId, null);
      await this.auditLogo(tx, actor, context);
      return current;
    });
    if (previous !== undefined) await this.dropStored(actor.tenantId, previous);
    await this.icons.sweep(actor.tenantId);
    return this.tenant.profile(actor.tenantId);
  }

  /** Best effort: the logo object and the icon set a replaced or removed logo had. */
  private async dropStored(
    tenantId: string,
    stored: { logoKey?: string; iconVersion?: string },
  ): Promise<void> {
    if (stored.logoKey !== undefined) await this.storage.deleteLogo(tenantId, stored.logoKey);
    if (stored.iconVersion !== undefined)
      await this.storage.deleteIconSet(tenantId, stored.iconVersion);
  }

  private async settingsOf(tx: Tx, tenantId: string): Promise<unknown> {
    const row = await lockTenantProfile(tx, tenantId);
    if (row === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    return row.settings;
  }

  private auditLogo(tx: Tx, actor: Actor, context?: AuditContext) {
    return this.audit.record(tx, {
      action: 'tenant.settings_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: actor.tenantId,
      after: { settingKeys: ['logo'] },
      ...(context === undefined ? {} : { context }),
    });
  }
}
