// Tenant envelope encryption (architecture.md §8 decision 8, CLAUDE.md invariant 7).
//
//   await withTenant(tenantId, async (tx) => {
//     const enc = await crypto.encrypt(tx, tenantId, new Sensitive(Buffer.from(cookie)));
//     await tx.update(...).set({ sessionEnc: enc }); // persisted in the same transaction
//   });
//
// Every tenant has independent random 32-byte DEKs, one per version, stored only wrapped by the
// master key of KeyProvider (tenant_encryption_keys). Methods take the caller's Tx: keys are created
// and read inside the caller's transaction, never in a nested withTenant, and nothing is cached
// between calls (a rolled-back version number is reused by the next commit, issue #40). So a caller
// must keep ciphertext inside its transaction until it commits: store it there, never publish it
// (queue, cache, response) before COMMIT.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Tx } from '../db/index.js';
import { CryptoError, KEY_BYTES, open, readKeyVersion, seal } from './envelope.js';
import { KeyProvider, KeyProviderError } from './key-provider.js';
import { Sensitive } from './sensitive.js';
import { type TenantKeyRecord, TenantKeyRepository } from './tenant-key.repository.js';

/** Domain of a blind index; each purpose derives its own key, so indexes never compare across. */
export type BlindIndexPurpose = 'phone';
/** Blind index input bound (bytes); inputs are short normalized identifiers. */
export const MAX_BLIND_INDEX_INPUT_BYTES = 1024;
/** Blind indexes derive from this DEK version, which is never deleted: stable across rotation. */
const BLIND_INDEX_KEY_VERSION = 1;

@Injectable()
export class CryptoService {
  constructor(
    private readonly keys: KeyProvider,
    private readonly repo: TenantKeyRepository,
  ) {}

  /** Creates the tenant's first DEK unless one exists; returns the current version. Idempotent. */
  async initialize(tx: Tx, tenantId: string): Promise<number> {
    return (await this.current(tx, tenantId)).keyVersion;
  }

  /**
   * Adds a new DEK version (under the tenant key lock) and returns it; new data is encrypted with
   * it from now on. Older versions are kept, so existing ciphertext still decrypts; nothing is
   * re-encrypted. On a tenant without keys this creates version 1.
   */
  async rotate(tx: Tx, tenantId: string): Promise<number> {
    return (await this.appendDek(tx, tenantId)).keyVersion;
  }

  /** Encrypts with the newest DEK version, creating version 1 on first use. */
  async encrypt(tx: Tx, tenantId: string, plaintext: Sensitive<Buffer>): Promise<Buffer> {
    const record = await this.current(tx, tenantId);
    const dek = await this.unwrap(tenantId, record);
    try {
      return seal(
        dek,
        { purpose: 'data', tenantId, keyVersion: record.keyVersion },
        plaintext.reveal(),
      );
    } finally {
      dek.fill(0);
    }
  }

  /**
   * Decrypts with exactly the DEK version in the envelope header (never another version).
   * Rejects with CryptoError CRYPTO_ENVELOPE_MALFORMED, CRYPTO_KEY_VERSION_UNKNOWN,
   * CRYPTO_AUTH_FAILED (tampered, other tenant, wrong key) or CRYPTO_DEK_UNWRAP_FAILED.
   */
  async decrypt(tx: Tx, tenantId: string, envelope: Buffer): Promise<Sensitive<Buffer>> {
    const keyVersion = readKeyVersion(envelope);
    const record = await this.repo.findVersion(tx, tenantId, keyVersion);
    if (record === undefined) throw new CryptoError('CRYPTO_KEY_VERSION_UNKNOWN');
    const dek = await this.unwrap(tenantId, record);
    try {
      return new Sensitive(open(dek, { purpose: 'data', tenantId }, envelope));
    } finally {
      dek.fill(0);
    }
  }

  /**
   * Deterministic lookup token (64 hex characters): HMAC-SHA256 over the UTF-8 value, keyed by
   * HKDF-SHA256(DEK version 1, salt = tenant UUID, info = purpose). Equal values give equal
   * indexes within a tenant and purpose, different ones across tenants; rotation keeps them stable.
   * The value must already be normalized (e.g. E.164 phone): no normalization happens here.
   */
  async blindIndex(
    tx: Tx,
    tenantId: string,
    value: Sensitive<string>,
    purpose: BlindIndexPurpose = 'phone',
  ): Promise<string> {
    const text = value.reveal();
    if (
      typeof text !== 'string' ||
      text.length === 0 ||
      Buffer.byteLength(text, 'utf8') > MAX_BLIND_INDEX_INPUT_BYTES
    ) {
      throw new CryptoError('CRYPTO_INPUT_INVALID');
    }
    let record = await this.repo.findVersion(tx, tenantId, BLIND_INDEX_KEY_VERSION);
    if (record === undefined) {
      await this.current(tx, tenantId);
      record = await this.repo.findVersion(tx, tenantId, BLIND_INDEX_KEY_VERSION);
    }
    if (record === undefined) throw new CryptoError('CRYPTO_KEY_VERSION_UNKNOWN');
    const dek = await this.unwrap(tenantId, record);
    const salt = Buffer.from(tenantId.toLowerCase(), 'utf8');
    let key: Buffer | undefined;
    try {
      key = Buffer.from(hkdfSync('sha256', dek, salt, `spamkt-blind-index-v1\0${purpose}`, 32));
      return createHmac('sha256', key).update(text, 'utf8').digest('hex');
    } finally {
      dek.fill(0);
      key?.fill(0);
    }
  }

  /**
   * The newest DEK visible to this transaction (committed, or this transaction's own uncommitted
   * append; readers take no lock, so it is not a serialized "latest"). The result is used only
   * within the caller's transaction and never cached. Creates version 1 under the tenant lock when
   * the tenant has none.
   */
  private async current(tx: Tx, tenantId: string): Promise<TenantKeyRecord> {
    const latest = await this.repo.latestVersion(tx, tenantId);
    return latest ?? this.appendDek(tx, tenantId, true);
  }

  /**
   * Adds the next DEK version; with `onlyIfNone`, first takes the tenant lock and returns the
   * newest version instead when one exists (a concurrent first use may have committed version 1).
   * The master key is fetched before any tenant lock is taken: the lock and the transaction are then
   * held only for local work (sealing), never for a KeyProvider/KMS call.
   */
  private async appendDek(tx: Tx, tenantId: string, onlyIfNone = false): Promise<TenantKeyRecord> {
    const masterKeyVersion = this.keys.currentVersion();
    const masterKeyKcv = await this.keys.fingerprint(masterKeyVersion);
    const master = await this.keys.masterKey(masterKeyVersion);
    try {
      if (onlyIfNone) {
        await this.repo.lockTenant(tx, tenantId);
        const existing = await this.repo.latestVersion(tx, tenantId);
        if (existing !== undefined) return existing;
      }
      return await this.repo.appendVersion(tx, tenantId, (keyVersion) => {
        const dek = randomBytes(KEY_BYTES);
        try {
          const wrappedDek = seal(master, { purpose: 'dek', tenantId, keyVersion }, dek);
          return Promise.resolve({ masterKeyVersion, masterKeyKcv, wrappedDek });
        } finally {
          dek.fill(0);
        }
      });
    } finally {
      master.fill(0);
    }
  }

  /** The plain DEK of `record`; the caller zeroes it after use. */
  private async unwrap(tenantId: string, record: TenantKeyRecord): Promise<Buffer> {
    const expected = Buffer.from(await this.keys.fingerprint(record.masterKeyVersion), 'utf8');
    const stored = Buffer.from(record.masterKeyKcv, 'utf8');
    if (expected.length !== stored.length || !timingSafeEqual(expected, stored)) {
      throw new KeyProviderError('CRYPTO_MASTER_KEY_MISMATCH');
    }
    const master = await this.keys.masterKey(record.masterKeyVersion);
    try {
      if (readKeyVersion(record.wrappedDek) !== record.keyVersion) {
        throw new CryptoError('CRYPTO_DEK_UNWRAP_FAILED');
      }
      const dek = open(master, { purpose: 'dek', tenantId }, record.wrappedDek);
      if (dek.length !== KEY_BYTES) {
        dek.fill(0);
        throw new CryptoError('CRYPTO_DEK_UNWRAP_FAILED');
      }
      return dek;
    } catch (error) {
      if (error instanceof CryptoError) throw new CryptoError('CRYPTO_DEK_UNWRAP_FAILED');
      throw error;
    } finally {
      master.fill(0);
    }
  }
}
