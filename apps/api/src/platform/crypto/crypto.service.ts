// Tenant envelope encryption (architecture.md §8 decision 8, CLAUDE.md invariant 7).
//
//   await withTenant(tenantId, async (tx) => {
//     const binding = `channel_accounts.session_enc:${accountId}`; // where it is stored (AAD)
//     const enc = await crypto.encrypt(tx, tenantId, binding, new Sensitive(Buffer.from(cookie)));
//     await tx.update(...).set({ sessionEnc: enc }); // persisted in the same transaction
//   });
//
// The caller names where the ciphertext lives (`binding`, envelope.ts convention) on both encrypt
// and decrypt: it is authenticated, so an envelope copied to another row or column fails.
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
import { types } from 'node:util';
import { Injectable } from '@nestjs/common';
import { DbAccessError, type Tx } from '../db/index.js';
import {
  bindingSchema,
  CryptoError,
  KEY_BYTES,
  MAX_PLAINTEXT_BYTES,
  open,
  readKeyVersion,
  seal,
} from './envelope.js';
import { dekCheckValue, KeyProvider, KeyProviderError, keyCheckValue } from './key-provider.js';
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
/** AAD binding of a wrapped DEK (envelope.ts convention); tenant and version are in the AAD too. */
const dekBinding = (keyVersion: number) => `tenant_encryption_keys.wrapped_dek:${keyVersion}`;
/** A DEK record, with its plain DEK when this call already holds it (the caller zeroes it). */
interface Dek {
  record: TenantKeyRecord;
  plain?: Buffer;
}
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
    return guard(async () => keyVersionOf(await this.current(tx, tenantId)));
  }

  /**
   * Adds a new DEK version (under the tenant key lock) and returns it; new data is encrypted with
   * it from now on. Older versions are kept, so existing ciphertext still decrypts; nothing is
   * re-encrypted. On a tenant without keys this creates version 1.
   */
  async rotate(tx: Tx, tenantId: string): Promise<number> {
    return guard(async () => keyVersionOf(await this.appendDek(tx, tenantId)));
  }

  /**
   * Encrypts for `binding` (where the ciphertext is stored) with the newest DEK version (see
   * current(): creates version 1 on first use, appends one after a master key upgrade). The input
   * (a real Sensitive holding a Buffer of at most MAX_PLAINTEXT_BYTES, a valid binding) is checked
   * first: invalid input rejects with CRYPTO_INPUT_INVALID before any query or KeyProvider call.
   */
  async encrypt(
    tx: Tx,
    tenantId: string,
    binding: string,
    plaintext: Sensitive<Buffer>,
  ): Promise<Buffer> {
    const data = Sensitive.is(plaintext) ? plaintext.reveal() : undefined;
    if (!Buffer.isBuffer(data) || data.length > MAX_PLAINTEXT_BYTES || !validBinding(binding)) {
      if (Buffer.isBuffer(data)) data.fill(0);
      throw new CryptoError('CRYPTO_INPUT_INVALID');
    }
    try {
      return await guard(async () => {
        const { record, plain } = await this.current(tx, tenantId);
        // A DEK this call appended is used as is: no KeyProvider call while holding the lock.
        const dek = plain ?? (await this.unwrap(tenantId, record));
        try {
          const ctx = {
            purpose: 'data' as const,
            tenantId,
            binding,
            keyVersion: record.keyVersion,
          };
          return seal(dek, ctx, data);
        } finally {
          dek.fill(0);
        }
      });
    } finally {
      data.fill(0); // reveal() returned our own copy
    }
  }

  /**
   * Decrypts an envelope sealed for `binding` with exactly the DEK version in its header (never
   * another version); another binding is CRYPTO_AUTH_FAILED, an invalid one CRYPTO_INPUT_INVALID.
   * Rejects with CRYPTO_ENVELOPE_MALFORMED, CRYPTO_KEY_VERSION_UNKNOWN, CRYPTO_AUTH_FAILED
   * (tampered, other tenant, wrong key), CRYPTO_OPERATION_FAILED (a cipher fault other than
   * authentication, passed through from the codec), CRYPTO_DEK_UNWRAP_FAILED (stored DEK),
   * CRYPTO_MASTER_KEY_* (key provider), CRYPTO_TENANT_* (tenant context) or
   * CRYPTO_KEY_STORE_FAILED (key query).
   */
  async decrypt(
    tx: Tx,
    tenantId: string,
    binding: string,
    envelope: Buffer,
  ): Promise<Sensitive<Buffer>> {
    if (!validBinding(binding)) throw new CryptoError('CRYPTO_INPUT_INVALID');
    return guard(async () => {
      const keyVersion = readKeyVersion(envelope);
      const record = await this.repo.findVersion(tx, tenantId, keyVersion);
      if (record === undefined) throw new CryptoError('CRYPTO_KEY_VERSION_UNKNOWN');
      const dek = await this.unwrap(tenantId, record);
      try {
        const plain = open(dek, { purpose: 'data', tenantId, binding }, envelope);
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
   * Never creates a key (owner decision 1c on #43): a tenant without DEK version 1 rejects with
   * CRYPTO_TENANT_KEY_MISSING after a read only, so a lookup works in a READ ONLY transaction.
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
      const record = await this.repo.findVersion(tx, tenantId, BLIND_INDEX_KEY_VERSION);
      if (record === undefined) throw new CryptoError('CRYPTO_TENANT_KEY_MISSING');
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
   * the tenant has none. Appends a DEK under the current master key only when keys.currentVersion()
   * is greater than the master key version of the newest DEK (owner decision 4a on #43): a process
   * still on an older master key (rolling deploy, rollback) never appends; nothing is rewrapped.
   */
  private async current(tx: Tx, tenantId: string): Promise<Dek> {
    const latest = await this.repo.latestVersion(tx, tenantId);
    if (latest === undefined) return this.appendDek(tx, tenantId, 1);
    const masterKeyVersion = await fromProvider(() => this.keys.currentVersion());
    if (masterKeyVersion > latest.masterKeyVersion) {
      return this.appendDek(tx, tenantId, latest.keyVersion + 1);
    }
    return { record: latest };
  }

  /**
   * Adds the next DEK version under the tenant lock and returns it with its plain DEK. With
   * `expected`, appends only if the next version is `expected`; otherwise a concurrent first use or
   * master key upgrade appended it while this call waited, and the newest version is used instead:
   * with its plain DEK when wrapped under this call's master key, as is when under a newer one, and
   * appended over (the lock is held by then) when under an older one. The master key and KCV are
   * fetched, and checked against each other (CRYPTO_MASTER_KEY_MISMATCH, nothing stored), before
   * the lock, so the lock is never held for a KeyProvider/KMS call. Whether an append happens is
   * known only under the lock, so a loser may fetch a master key it does not use.
   */
  private async appendDek(tx: Tx, tenantId: string, expected?: number): Promise<Dek> {
    const masterKeyVersion = await fromProvider(() => this.keys.currentVersion());
    const masterKeyKcv = await this.fingerprint(masterKeyVersion);
    const master = await this.masterKey(masterKeyVersion);
    let plain: Buffer | undefined;
    try {
      if (keyCheckValue(master) !== masterKeyKcv)
        throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
      for (let accept = expected; ; accept = undefined) {
        try {
          const record = await this.repo.appendVersion(tx, tenantId, (keyVersion) => {
            // A rejection from build inserts nothing and runs no SQL: the transaction stays usable.
            if (accept !== undefined && keyVersion !== accept) return Promise.reject(EXISTING);
            plain = randomBytes(KEY_BYTES);
            const ctx = { purpose: 'dek' as const, tenantId, keyVersion };
            const wrappedDek = seal(master, { ...ctx, binding: dekBinding(keyVersion) }, plain);
            const dekKcv = dekCheckValue(plain);
            return Promise.resolve({ masterKeyVersion, masterKeyKcv, wrappedDek, dekKcv });
          });
          return { record, plain: plain! };
        } catch (error) {
          plain?.fill(0);
          if (error !== EXISTING) throw error;
        }
        // The internal symbol never escapes: a re-read that finds nothing is a key store fault.
        const existing = await this.repo.latestVersion(tx, tenantId);
        if (existing === undefined) throw new CryptoError('CRYPTO_KEY_STORE_FAILED');
        if (existing.masterKeyVersion > masterKeyVersion) return { record: existing };
        if (existing.masterKeyVersion === masterKeyVersion) {
          if (existing.masterKeyKcv !== masterKeyKcv) {
            throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
          }
          return { record: existing, plain: unwrapWith(master, tenantId, existing) };
        }
      }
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
    if (types.isUint8Array(master) && master.length === KEY_BYTES) {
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
      return unwrapWith(master, tenantId, record);
    } finally {
      master.fill(0);
    }
  }
}

/**
 * Opens the wrapped DEK of `record` with `master` (already checked against the stored KCV) and
 * checks the plain DEK against dek_kcv. Only faults of the stored row (bad header, failed
 * authentication, wrong length or DEK check value) become CRYPTO_DEK_UNWRAP_FAILED.
 */
function unwrapWith(master: Buffer, tenantId: string, record: TenantKeyRecord): Buffer {
  const { keyVersion, wrappedDek } = record;
  try {
    if (readKeyVersion(wrappedDek) !== keyVersion)
      throw new CryptoError('CRYPTO_DEK_UNWRAP_FAILED');
    const dek = open(
      master,
      { purpose: 'dek', tenantId, binding: dekBinding(keyVersion) },
      wrappedDek,
    );
    if (dek.length !== KEY_BYTES || dekCheckValue(dek) !== record.dekKcv) {
      dek.fill(0);
      throw new CryptoError('CRYPTO_DEK_UNWRAP_FAILED');
    }
    return dek;
  } catch (error) {
    const stored = error instanceof CryptoError && STORED_DEK_FAULTS.has(error.code);
    throw stored ? new CryptoError('CRYPTO_DEK_UNWRAP_FAILED') : error;
  }
}

/** The version of `dek`, zeroing its plain DEK (initialize and rotate report only the version). */
function keyVersionOf({ record, plain }: Dek): number {
  plain?.fill(0);
  return record.keyVersion;
}

const validBinding = (binding: unknown) => bindingSchema.safeParse(binding).success;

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
