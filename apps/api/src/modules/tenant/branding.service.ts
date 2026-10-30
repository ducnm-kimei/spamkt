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
    let previous: string | undefined;
    try {
      previous = await withTenant(actor.tenantId, async (tx) => {
        const current = keyOf(await this.settingsOf(tx, actor.tenantId));
        await setTenantLogo(tx, actor.tenantId, { key: copy, contentType: type });
        await this.auditLogo(tx, actor, context);
        return current;
      });
    } catch (error) {
      await this.storage.deleteLogo(actor.tenantId, copy);
      throw error;
    }
    await this.storage.deleteLogo(actor.tenantId, upload);
    if (previous !== undefined) await this.storage.deleteLogo(actor.tenantId, previous);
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
