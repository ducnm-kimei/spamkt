// Tenant logo flow (S1-12f). The upload slot is a presigned POST for a server-chosen key; the file goes
// straight to the object store, so the server only trusts what it reads back: association checks the
// key shape under the caller's tenant, the stored size and the first bytes (png/jpeg/webp magic bytes,
// never the declared Content-Type) BEFORE the key is stored. Store and audit (settingKeys only, no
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
import { lockTenantProfile, setTenantLogo } from './tenant.repository.js';
import { TenantService } from './tenant.service.js';

type Actor = { tenantId: string; userId: string };
const keyOf = (settings: unknown): string | undefined => {
  const key = (settings as { logoKey?: unknown } | null)?.logoKey;
  return typeof key === 'string' ? key : undefined;
};
const invalid = () => new AppException(400, BRANDING_ERROR_CODES.LOGO_INVALID);
const notUploaded = () => new AppException(409, BRANDING_ERROR_CODES.LOGO_NOT_UPLOADED);

@Injectable()
export class BrandingService {
  constructor(
    @Inject(BrandingStorage) private readonly storage: BrandingStorage,
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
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
    try {
      this.storage.assertLogoKey(actor.tenantId, key);
    } catch (error) {
      if (error instanceof BrandingKeyError) throw invalid();
      throw error;
    }
    const head = await this.storage.headLogo(actor.tenantId, key);
    if (head === undefined) throw notUploaded();
    const prefix =
      head.size > LOGO_MAX_BYTES
        ? undefined
        : await this.storage.readLogoPrefix(actor.tenantId, key);
    if (prefix === undefined && head.size <= LOGO_MAX_BYTES) throw notUploaded();
    const type = prefix === undefined ? undefined : detectLogoContentType(prefix);
    if (type === undefined || head.size < 1) {
      const current = await withTenant(actor.tenantId, async (tx) =>
        keyOf((await lockTenantProfile(tx, actor.tenantId))?.settings),
      );
      if (current !== key) await this.storage.deleteLogo(actor.tenantId, key);
      throw invalid();
    }
    const previous = await withTenant(actor.tenantId, async (tx) => {
      const current = keyOf(await this.settingsOf(tx, actor.tenantId));
      if (current === key) return current; // already the logo: nothing written or audited
      await setTenantLogo(tx, actor.tenantId, { key, contentType: type });
      await this.auditLogo(tx, actor, context);
      return current;
    });
    if (previous !== undefined && previous !== key) {
      await this.storage.deleteLogo(actor.tenantId, previous);
    }
    return this.tenant.profile(actor.tenantId);
  }

  async remove(actor: Actor, context?: AuditContext): Promise<TenantProfileResponse> {
    const previous = await withTenant(actor.tenantId, async (tx) => {
      const current = keyOf(await this.settingsOf(tx, actor.tenantId));
      if (current === undefined) return undefined;
      await setTenantLogo(tx, actor.tenantId, null);
      await this.auditLogo(tx, actor, context);
      return current;
    });
    if (previous !== undefined) await this.storage.deleteLogo(actor.tenantId, previous);
    return this.tenant.profile(actor.tenantId);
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
