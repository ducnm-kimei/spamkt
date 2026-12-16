// Sessions use existing tenant DEKs only. No plaintext file or key cache; errors carry codes only.
import * as crypto from '@spamkt/shared/crypto';
import { scopeId } from '../config.js';
import { GatewayDbError, type GatewayDb } from '../db/gateway-db.js';
import * as files from './credentials.js';
import { credentialsSchema, type ZaloCredentials } from './credentials-schema.js';

const context = (s: files.CredentialScope) => ({
  purpose: 'data' as const,
  tenantId: s.tenantId,
  binding: `channel_accounts.session_enc:${s.channelAccountId}`,
});

export class DbCredentialError extends Error {
  constructor(
    readonly code:
      | 'CREDENTIALS_ACCOUNT_IN_USE'
      | 'CREDENTIALS_ACCOUNT_MISMATCH'
      | 'CREDENTIALS_DEK_MISSING'
      | 'CREDENTIALS_ACCOUNT_INACTIVE'
      | 'CREDENTIALS_IO'
      | 'SEALED_OPEN_FAILED',
  ) {
    super(code);
  }
}
export class DbCredentialStore {
  readonly #source: crypto.MasterKeySource;
  readonly #identities = new Map<string, string | null>();
  constructor(
    readonly db: GatewayDb,
    config: crypto.CryptoConfig,
  ) {
    const key = (v: number) => {
      const material =
        v === config.masterKeyVersion ? config.masterKey() : config.historicalMasterKey(v);
      if (!material) throw new crypto.CryptoError('CRYPTO_MASTER_KEY_UNKNOWN');
      return material;
    };
    this.#source = {
      currentVersion: () => config.masterKeyVersion,
      masterKey: async (v) => key(v),
      fingerprint: async (v) => {
        const material = key(v);
        try {
          return crypto.keyCheckValue(material);
        } finally {
          material.fill(0);
        }
      },
    };
  }
  selfUid(scope: files.CredentialScope): string | null {
    return (
      this.#identities.get(
        `${scope.tenantId.toLowerCase()}:${scope.channelAccountId.toLowerCase()}`,
      ) ?? null
    );
  }
  #scope(scope: files.CredentialScope) {
    const tenant = scopeId.safeParse(scope.tenantId),
      account = scopeId.safeParse(scope.channelAccountId);
    if (!tenant.success || !account.success)
      throw new files.CredentialStoreError('CREDENTIALS_SCOPE_INVALID');
    return { tenantId: tenant.data, channelAccountId: account.data };
  }
  async load(scope: files.CredentialScope): Promise<ZaloCredentials | null> {
    const s = this.#scope(scope);
    const identity = `${s.tenantId}:${s.channelAccountId}`;
    this.#identities.delete(identity);
    try {
      return await this.db.withTenant(s.tenantId, async (q) => {
        const row = await q.readSession(s.channelAccountId);
        this.#identities.set(identity, row?.selfUid ?? null);
        if (!row?.sessionEnc) return null;
        let dek: Buffer | undefined, plain: Buffer | undefined;
        try {
          const record = await q.dekVersion(crypto.readKeyVersion(row.sessionEnc));
          if (!record) throw new crypto.CryptoError('CRYPTO_KEY_VERSION_UNKNOWN');
          dek = await crypto.openStoredDek(this.#source, s.tenantId, record);
          plain = crypto.open(dek, context(s), row.sessionEnc);
          return credentialsSchema.parse(JSON.parse(plain.toString('utf8')));
        } catch (error) {
          if (error instanceof GatewayDbError) throw error;
          throw new files.CredentialStoreError('CREDENTIALS_DECRYPT_FAILED');
        } finally {
          dek?.fill(0);
          plain?.fill(0);
        }
      });
    } catch (error) {
      if (error instanceof files.CredentialStoreError || error instanceof GatewayDbError)
        throw error;
      throw new files.CredentialStoreError('CREDENTIALS_IO');
    }
  }
  /**
   * Opens an envelope sealed with the tenant's DEK (S11-04b: the portal's code delivery) bound to
   * `binding`. The caller zeroes the returned plaintext. Any failure (unknown key version, wrong
   * tenant or binding, tampering, DB) is one `SEALED_OPEN_FAILED`: the cause may quote the data.
   */
  async openSealed(tenantId: string, binding: string, sealed: Buffer): Promise<Buffer> {
    try {
      const tenant = scopeId.parse(tenantId);
      return await this.db.withTenant(tenant, async (q) => {
        let dek: Buffer | undefined;
        try {
          const record = await q.dekVersion(crypto.readKeyVersion(sealed));
          if (!record) throw new crypto.CryptoError('CRYPTO_KEY_VERSION_UNKNOWN');
          dek = await crypto.openStoredDek(this.#source, tenant, record);
          return crypto.open(dek, { purpose: 'data', tenantId: tenant, binding }, sealed);
        } finally {
          dek?.fill(0);
        }
      });
    } catch {
      throw new DbCredentialError('SEALED_OPEN_FAILED');
    }
  }
  async save(
    scope: files.CredentialScope,
    credentials: ZaloCredentials,
    identity: { selfUid: string; displayName: string | null },
  ): Promise<void> {
    const s = this.#scope(scope);
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) throw new files.CredentialStoreError('CREDENTIALS_INVALID');
    try {
      await this.db.withTenant(s.tenantId, async (q) => {
        let dek: Buffer | undefined, plain: Buffer | undefined;
        try {
          const record = await q.latestDek();
          if (!record) throw new DbCredentialError('CREDENTIALS_DEK_MISSING');
          dek = await crypto.openStoredDek(this.#source, s.tenantId, record);
          plain = Buffer.from(JSON.stringify(parsed.data), 'utf8');
          const enc = crypto.seal(dek, { ...context(s), keyVersion: record.keyVersion }, plain);
          const written = await q.writeSession(
            s.channelAccountId,
            enc,
            record.keyVersion,
            identity.selfUid,
            identity.displayName,
          );
          if (written === 0) {
            const row = await q.readIdentity(s.channelAccountId);
            const mismatch =
              row?.lifecycle === 'active' &&
              row.selfUid !== null &&
              row.selfUid !== identity.selfUid;
            throw new DbCredentialError(
              mismatch ? 'CREDENTIALS_ACCOUNT_MISMATCH' : 'CREDENTIALS_ACCOUNT_INACTIVE',
            );
          }
        } finally {
          dek?.fill(0);
          plain?.fill(0);
        }
      });
    } catch (error) {
      if (error instanceof GatewayDbError && error.code === 'ACCOUNT_IN_USE')
        throw new DbCredentialError('CREDENTIALS_ACCOUNT_IN_USE');
      if (error instanceof crypto.CryptoError || error instanceof DbCredentialError) throw error;
      throw new DbCredentialError('CREDENTIALS_IO');
    }
  }
}
