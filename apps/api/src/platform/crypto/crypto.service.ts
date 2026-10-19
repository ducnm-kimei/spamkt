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
//
// Errors: every public method rejects with CryptoError (stable code, fixed message, no cause) or
// with a database error (DbAccessError TX_*, SQLSTATE) unchanged.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Tx } from '../db/index.js';
import { CryptoError, KEY_BYTES, open, readKeyVersion, seal } from './envelope.js';
import { KeyProvider, KeyProviderError } from './key-provider.js';
import { Sensitive } from './sensitive.js';
import {
  TenantKeyError,
  type TenantKeyRecord,
  TenantKeyRepository,
} from './tenant-key.repository.js';

/** Domain of a blind index; each purpose derives its own key, so indexes never compare across. */
export type BlindIndexPurpose = 'phone';
/** Blind index input bound (bytes); inputs are short normalized identifiers. */
export const MAX_BLIND_INDEX_INPUT_BYTES = 1024;
/** Blind indexes derive from this DEK version, which is never deleted: stable across rotation. */
const BLIND_INDEX_KEY_VERSION = 1;
/** What appendDek's build callback rejects with when `onlyIfNone` finds an existing version. */
const EXISTING = Symbol('existing DEK');

@Injectable()
export class CryptoService {
  constructor(
    private readonly keys: KeyProvider,
    private readonly repo: TenantKeyRepository,
  ) {}

  /** Creates the tenant's first DEK unless one exists; returns the current version. Idempotent. */
  async initialize(tx: Tx, tenantId: string): Promise<number> {
    return guard(async () => (await this.current(tx, tenantId)).keyVersion);
  }

  /**
   * Adds a new DEK version (under the tenant key lock) and returns it; new data is encrypted with
   * it from now on. Older versions are kept, so existing ciphertext still decrypts; nothing is
   * re-encrypted. On a tenant without keys this creates version 1.
   */
  async rotate(tx: Tx, tenantId: string): Promise<number> {
    return guard(async () => (await this.appendDek(tx, tenantId)).keyVersion);
  }

  /** Encrypts with the newest DEK version, creating version 1 on first use. */
  async encrypt(tx: Tx, tenantId: string, plaintext: Sensitive<Buffer>): Promise<Buffer> {
    if (!Sensitive.is(plaintext)) throw new CryptoError('CRYPTO_INPUT_INVALID');
    return guard(async () => {
      const record = await this.current(tx, tenantId);
      const dek = await this.unwrap(tenantId, record);
      try {
        const { keyVersion } = record;
        return seal(dek, { purpose: 'data', tenantId, keyVersion }, plaintext.reveal());
      } finally {
        dek.fill(0);
      }
    });
  }

  /**
   * Decrypts with exactly the DEK version in the envelope header (never another version).
   * Rejects with CRYPTO_ENVELOPE_MALFORMED, CRYPTO_KEY_VERSION_UNKNOWN, CRYPTO_AUTH_FAILED
   * (tampered, other tenant, wrong key), CRYPTO_DEK_UNWRAP_FAILED (stored DEK), CRYPTO_MASTER_KEY_*
   * (key provider) or CRYPTO_TENANT_* (tenant context).
   */
  async decrypt(tx: Tx, tenantId: string, envelope: Buffer): Promise<Sensitive<Buffer>> {
    return guard(async () => {
      const keyVersion = readKeyVersion(envelope);
      const record = await this.repo.findVersion(tx, tenantId, keyVersion);
      if (record === undefined) throw new CryptoError('CRYPTO_KEY_VERSION_UNKNOWN');
      const dek = await this.unwrap(tenantId, record);
      try {
        return new Sensitive(open(dek, { purpose: 'data', tenantId }, envelope));
      } finally {
        dek.fill(0);
      }
    });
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
    const text = Sensitive.is(value) ? value.reveal() : undefined;
    if (
      typeof text !== 'string' ||
      text.length === 0 ||
      Buffer.byteLength(text, 'utf8') > MAX_BLIND_INDEX_INPUT_BYTES
    ) {
      throw new CryptoError('CRYPTO_INPUT_INVALID');
    }
    return guard(async () => {
      let record = await this.repo.findVersion(tx, tenantId, BLIND_INDEX_KEY_VERSION);
      if (record === undefined) {
        const latest = await this.current(tx, tenantId);
        record =
          latest.keyVersion === BLIND_INDEX_KEY_VERSION
            ? latest
            : await this.repo.findVersion(tx, tenantId, BLIND_INDEX_KEY_VERSION);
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
    });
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
   * Adds the next DEK version under the tenant lock, taken once (by appendVersion). With
   * `onlyIfNone`, returns the newest version instead when the locked re-read finds one (a
   * concurrent first use committed version 1 while this call waited for the lock).
   * The master key and KCV are fetched before the lock, so the lock is held only for local work
   * (sealing), never for a KeyProvider/KMS call. Whether an append happens is known only under the
   * lock, so the loser of a concurrent first use has fetched a master key it does not use: "no
   * provider call under the lock" wins over "fetch only when appending".
   */
  private async appendDek(tx: Tx, tenantId: string, onlyIfNone = false): Promise<TenantKeyRecord> {
    const masterKeyVersion = this.keys.currentVersion();
    const masterKeyKcv = await this.keys.fingerprint(masterKeyVersion);
    const master = await this.masterKey(masterKeyVersion);
    try {
      return await this.repo.appendVersion(tx, tenantId, (keyVersion) => {
        // A rejection from build inserts nothing and runs no SQL: the transaction stays usable.
        if (onlyIfNone && keyVersion !== 1) return Promise.reject(EXISTING);
        const dek = randomBytes(KEY_BYTES);
        try {
          const wrappedDek = seal(master, { purpose: 'dek', tenantId, keyVersion }, dek);
          return Promise.resolve({ masterKeyVersion, masterKeyKcv, wrappedDek });
        } finally {
          dek.fill(0);
        }
      });
    } catch (error) {
      const existing = error === EXISTING ? await this.repo.latestVersion(tx, tenantId) : undefined;
      if (existing === undefined) throw error;
      return existing;
    } finally {
      master.fill(0);
    }
  }

  /** The master key of `version`, checked to be KEY_BYTES long; the caller zeroes it. */
  private async masterKey(version: number): Promise<Buffer> {
    const master = await this.keys.masterKey(version);
    if (Buffer.isBuffer(master) && master.length === KEY_BYTES) return master;
    if (Buffer.isBuffer(master)) master.fill(0);
    throw new CryptoError('CRYPTO_MASTER_KEY_INVALID');
  }

  /** The plain DEK of `record`; the caller zeroes it after use. */
  private async unwrap(tenantId: string, record: TenantKeyRecord): Promise<Buffer> {
    const expected = Buffer.from(await this.keys.fingerprint(record.masterKeyVersion), 'utf8');
    const stored = Buffer.from(record.masterKeyKcv, 'utf8');
    if (expected.length !== stored.length || !timingSafeEqual(expected, stored)) {
      throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
    }
    const master = await this.masterKey(record.masterKeyVersion);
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
      // Only faults of the stored row (bad header, failed authentication) are blamed on the DEK.
      const stored = error instanceof CryptoError && STORED_DEK_FAULTS.has(error.code);
      throw stored ? new CryptoError('CRYPTO_DEK_UNWRAP_FAILED') : error;
    } finally {
      master.fill(0);
    }
  }
}

const STORED_DEK_FAULTS = new Set<CryptoError['code']>([
  'CRYPTO_AUTH_FAILED',
  'CRYPTO_ENVELOPE_MALFORMED',
]);

const TENANT_KEY_CODES = {
  TENANT_KEY_CONTEXT_MISMATCH: 'CRYPTO_TENANT_CONTEXT_MISMATCH',
  TENANT_KEY_TENANT_MISSING: 'CRYPTO_TENANT_MISSING',
  TENANT_KEY_INVALID_MATERIAL: 'CRYPTO_MASTER_KEY_INVALID', // a bad version or KCV from the provider
} as const satisfies Record<TenantKeyError['code'], CryptoError['code']>;

/** Runs `work`, turning KeyProviderError and TenantKeyError into CryptoError; others unchanged. */
async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof KeyProviderError) throw new CryptoError(error.code);
    if (error instanceof TenantKeyError) throw new CryptoError(TENANT_KEY_CODES[error.code]);
    throw error;
  }
}
