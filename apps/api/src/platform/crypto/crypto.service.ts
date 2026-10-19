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
// with DbAccessError (TX_*) from withTenant unchanged. A failed key query is
// CRYPTO_KEY_STORE_FAILED carrying only its SQLSTATE (`sqlState`, e.g. 40001 for a retry); any
// other KeyProvider failure (KMS SDK, network) is CRYPTO_KEY_PROVIDER_FAILED, with no detail.
import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DbAccessError, type Tx } from '../db/index.js';
import {
  CryptoError,
  KEY_BYTES,
  MAX_PLAINTEXT_BYTES,
  open,
  readKeyVersion,
  seal,
} from './envelope.js';
import { KeyProvider, KeyProviderError, keyCheckValue } from './key-provider.js';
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
/** What appendDek's build callback rejects with when another call appended the expected version. */
const EXISTING = Symbol('existing DEK');
/** Format of a key check value (keyCheckValue): 8 bytes as lowercase hex. */
const KCV_FORMAT = /^[0-9a-f]{16}$/;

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

  /**
   * Encrypts with the newest DEK version, creating version 1 on first use. When that version is
   * wrapped under a master key version other than keys.currentVersion() (the master key changed),
   * a new DEK is appended under the current master key first; nothing is rewrapped. The input (a real
   * Sensitive holding a Buffer of at most MAX_PLAINTEXT_BYTES) is checked first: invalid input
   * rejects with CRYPTO_INPUT_INVALID before any query or KeyProvider call, so it creates no DEK.
   */
  async encrypt(tx: Tx, tenantId: string, plaintext: Sensitive<Buffer>): Promise<Buffer> {
    const data = Sensitive.is(plaintext) ? plaintext.reveal() : undefined;
    if (!Buffer.isBuffer(data) || data.length > MAX_PLAINTEXT_BYTES) {
      if (Buffer.isBuffer(data)) data.fill(0);
      throw new CryptoError('CRYPTO_INPUT_INVALID');
    }
    try {
      return await guard(async () => {
        let record = await this.current(tx, tenantId);
        if (record.masterKeyVersion !== (await fromProvider(() => this.keys.currentVersion()))) {
          record = await this.appendDek(tx, tenantId, record.keyVersion + 1);
        }
        const dek = await this.unwrap(tenantId, record);
        try {
          return seal(dek, { purpose: 'data', tenantId, keyVersion: record.keyVersion }, data);
        } finally {
          dek.fill(0);
        }
      });
    } finally {
      data.fill(0); // reveal() returned our own copy
    }
  }

  /**
   * Decrypts with exactly the DEK version in the envelope header (never another version).
   * Rejects with CRYPTO_ENVELOPE_MALFORMED, CRYPTO_KEY_VERSION_UNKNOWN, CRYPTO_AUTH_FAILED
   * (tampered, other tenant, wrong key), CRYPTO_OPERATION_FAILED (a cipher fault other than
   * authentication, passed through from the codec), CRYPTO_DEK_UNWRAP_FAILED (stored DEK),
   * CRYPTO_MASTER_KEY_* (key provider), CRYPTO_TENANT_* (tenant context) or
   * CRYPTO_KEY_STORE_FAILED (key query).
   */
  async decrypt(tx: Tx, tenantId: string, envelope: Buffer): Promise<Sensitive<Buffer>> {
    return guard(async () => {
      const keyVersion = readKeyVersion(envelope);
      const record = await this.repo.findVersion(tx, tenantId, keyVersion);
      if (record === undefined) throw new CryptoError('CRYPTO_KEY_VERSION_UNKNOWN');
      const dek = await this.unwrap(tenantId, record);
      try {
        const plain = open(dek, { purpose: 'data', tenantId }, envelope);
        try {
          return new Sensitive(plain); // the box keeps its own copy
        } finally {
          plain.fill(0);
        }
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
    return latest ?? this.appendDek(tx, tenantId, 1);
  }

  /**
   * Adds the next DEK version under the tenant lock, taken once (by appendVersion). With
   * `expected`, appends only if the next version is `expected` and otherwise returns the newest
   * version (a concurrent first use or master-key switch appended it while this call waited).
   * The master key and KCV are fetched, and checked against each other (CRYPTO_MASTER_KEY_MISMATCH,
   * nothing stored), before the lock, so the lock is held only for local work (sealing), never for
   * a KeyProvider/KMS call. Whether an append happens is known only under the lock, so a loser has
   * fetched a master key it does not use: "no provider call under the lock" wins.
   */
  private async appendDek(tx: Tx, tenantId: string, expected?: number): Promise<TenantKeyRecord> {
    const masterKeyVersion = await fromProvider(() => this.keys.currentVersion());
    const masterKeyKcv = await this.fingerprint(masterKeyVersion);
    const master = await this.masterKey(masterKeyVersion);
    try {
      if (keyCheckValue(master) !== masterKeyKcv)
        throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
      return await this.repo.appendVersion(tx, tenantId, (keyVersion) => {
        // A rejection from build inserts nothing and runs no SQL: the transaction stays usable.
        if (expected !== undefined && keyVersion !== expected) return Promise.reject(EXISTING);
        const dek = randomBytes(KEY_BYTES);
        try {
          const wrappedDek = seal(master, { purpose: 'dek', tenantId, keyVersion }, dek);
          return Promise.resolve({ masterKeyVersion, masterKeyKcv, wrappedDek });
        } finally {
          dek.fill(0);
        }
      });
    } catch (error) {
      if (error !== EXISTING) throw error;
      // The internal symbol never escapes: a re-read that finds nothing is a key store fault.
      const existing = await this.repo.latestVersion(tx, tenantId);
      if (existing === undefined) throw new CryptoError('CRYPTO_KEY_STORE_FAILED');
      return existing;
    } finally {
      master.fill(0);
    }
  }

  /**
   * The master key of `version` as a KEY_BYTES-long Buffer; the caller zeroes it. A Uint8Array (what
   * KMS SDKs return) is accepted and moved into a Buffer. Anything else is CRYPTO_MASTER_KEY_INVALID,
   * and rejected key material (any typed array or DataView) is zeroed before rejecting.
   */
  private async masterKey(version: number): Promise<Buffer> {
    const master: unknown = await fromProvider(() => this.keys.masterKey(version));
    if (master instanceof Uint8Array && master.length === KEY_BYTES) {
      if (Buffer.isBuffer(master)) return master;
      const copy = Buffer.alloc(KEY_BYTES); // its own allocation, never a slice of the shared pool
      copy.set(master);
      master.fill(0);
      return copy;
    }
    if (ArrayBuffer.isView(master)) {
      new Uint8Array(master.buffer, master.byteOffset, master.byteLength).fill(0);
    }
    throw new CryptoError('CRYPTO_MASTER_KEY_INVALID');
  }

  /** The provider's key check value of `version`; a non-string or bad format is MASTER_KEY_INVALID. */
  private async fingerprint(version: number): Promise<string> {
    const kcv: unknown = await fromProvider(() => this.keys.fingerprint(version));
    if (typeof kcv !== 'string' || !KCV_FORMAT.test(kcv)) {
      throw new CryptoError('CRYPTO_MASTER_KEY_INVALID');
    }
    return kcv;
  }

  /** The plain DEK of `record`; the caller zeroes it after use. */
  private async unwrap(tenantId: string, record: TenantKeyRecord): Promise<Buffer> {
    // The KCV is not secret: a plain comparison is enough.
    if ((await this.fingerprint(record.masterKeyVersion)) !== record.masterKeyKcv) {
      throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
    }
    const master = await this.masterKey(record.masterKeyVersion);
    try {
      // The provider's key itself must match the stored KCV, not only its claimed fingerprint.
      if (keyCheckValue(master) !== record.masterKeyKcv) {
        throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
      }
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
  TENANT_KEY_DB_FAILED: 'CRYPTO_KEY_STORE_FAILED',
} as const satisfies Record<TenantKeyError['code'], CryptoError['code']>;

/**
 * Runs `work`, turning KeyProviderError and TenantKeyError into CryptoError; others unchanged
 * (provider calls are already mapped by fromProvider). Only CRYPTO_KEY_STORE_FAILED keeps sqlState.
 */
async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof KeyProviderError) throw new CryptoError(error.code);
    if (error instanceof TenantKeyError) {
      const code = TENANT_KEY_CODES[error.code];
      throw new CryptoError(code, code === 'CRYPTO_KEY_STORE_FAILED' ? error.sqlState : undefined);
    }
    throw error;
  }
}

/**
 * Awaits one KeyProvider call (inside guard). A failure that is not one of the known errors (a KMS
 * SDK or network error, whose message may carry ARNs or request ids) becomes
 * CRYPTO_KEY_PROVIDER_FAILED, dropping its message and cause.
 */
async function fromProvider<T>(call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      error instanceof CryptoError ||
      error instanceof KeyProviderError ||
      error instanceof TenantKeyError ||
      error instanceof DbAccessError
    ) {
      throw error;
    }
    throw new CryptoError('CRYPTO_KEY_PROVIDER_FAILED');
  }
}
