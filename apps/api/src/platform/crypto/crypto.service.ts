// Tenant envelope encryption (architecture.md §8 decision 8, CLAUDE.md invariant 7).
//
//   await withTenant(tenantId, async (tx) => {
//     const binding = `channel_accounts.session_enc:${accountId}`; // where it is stored (AAD)
//     const enc = await crypto.encrypt(tx, tenantId, binding, new Sensitive(Buffer.from(cookie)));
//     await tx.update(...).set({ sessionEnc: enc }); // persisted in the same transaction
//   });
//
// Every tenant has independent random 32-byte DEKs, one per version, stored only wrapped by the
// master key of KeyProvider (tenant_encryption_keys), and one independent random blind-index root
// (tenant_index_keys, index-key.ts) that no DEK change touches. Methods take the caller's Tx: keys
// are created and read inside the caller's transaction, never in a nested withTenant, and nothing
// is cached between calls (a rolled-back version number is reused by the next commit, issue #40).
// So a caller must keep ciphertext inside its transaction until it commits: store it there, never
// publish it (queue, cache, response) before COMMIT. Per call, every KeyProvider call comes before
// that call takes the tenant key lock (code under it only seals in process); the lock is held until
// COMMIT, so a later call in the same transaction may call the KeyProvider while holding it.
//
// Errors: every public method rejects with CryptoError (stable code, fixed message, no cause) or
// with DbAccessError (TX_*) from withTenant unchanged. A failed key query is
// CRYPTO_KEY_STORE_FAILED carrying only its SQLSTATE (`sqlState`, e.g. 40001 for a retry); any
// other KeyProvider failure (KMS SDK, network) is CRYPTO_KEY_PROVIDER_FAILED, with no detail.
import { randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { Injectable } from '@nestjs/common';
import { openStoredDek } from '@spamkt/shared/crypto';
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
import {
  type BlindIndexPurpose,
  blindIndexToken,
  type MasterKey,
  openIndexKey,
  wrapNewIndexKey,
} from './index-key.js';
import { dekCheckValue, KeyProvider, KeyProviderError, keyCheckValue } from './key-provider.js';
import { Sensitive } from './sensitive.js';
import {
  TenantKeyError,
  type TenantKeyRecord,
  TenantKeyRepository,
} from './tenant-key.repository.js';

export type { BlindIndexPurpose } from './index-key.js';
/** Blind index input bound (bytes); inputs are short normalized identifiers. */
export const MAX_BLIND_INDEX_INPUT_BYTES = 1024;
/** AAD binding of a wrapped DEK (envelope.ts convention); tenant and version are in the AAD too. */
const dekBinding = (keyVersion: number) => `tenant_encryption_keys.wrapped_dek_enc:${keyVersion}`;
/** A DEK record, with its plain DEK when this call already holds it (the caller zeroes it). */
interface Dek {
  record: TenantKeyRecord;
  plain?: Buffer;
}
/** appendDek's build rejection: another call appended the expected DEK (or any, in 'create'). */
class ExistingDek extends Error {
  constructor(readonly record: TenantKeyRecord) {
    super('existing DEK');
  }
}
/** Format of a key check value (keyCheckValue): 8 bytes as lowercase hex. */
const KCV_FORMAT = /^[0-9a-f]{16}$/;

@Injectable()
export class CryptoService {
  constructor(
    private readonly keys: KeyProvider,
    private readonly repo: TenantKeyRepository,
  ) {}

  /**
   * Creates DEK version 1 unless the tenant has a DEK, and the blind-index root unless it has one;
   * returns the newest DEK version. Never appends a DEK when one exists (owner 5(a) on #43), also
   * when a process with another master key committed version 1 while this call waited for the lock.
   * A missing root is never wrapped under a master older than the newest DEK's (4a): that is
   * CRYPTO_MASTER_KEY_OUTDATED, checked before wrapping and again under the lock.
   */
  async initialize(tx: Tx, tenantId: string): Promise<number> {
    return guard(async () => {
      const latest = await this.repo.latestVersion(tx, tenantId, true);
      if (latest?.hasIndexKey) return latest.keyVersion;
      return this.withMaster(async (master) => {
        if (latest !== undefined && master.version < latest.masterKeyVersion) {
          throw new CryptoError('CRYPTO_MASTER_KEY_OUTDATED');
        }
        // Wrapped before any lock; dropped by createIndexKey if another writer stored a root first.
        const material = wrapNewIndexKey(master, tenantId);
        const version =
          latest?.keyVersion ?? keyVersionOf(await this.appendDek(tx, tenantId, master, 'create'));
        await this.repo.createIndexKey(tx, tenantId, material);
        return version;
      });
    });
  }

  /**
   * Adds a new DEK version (under the tenant key lock) and returns it; new data is encrypted with
   * it from now on. Older versions are kept, so existing ciphertext still decrypts; nothing is
   * re-encrypted. On a tenant without keys this creates version 1. Like every append, rejects with
   * CRYPTO_MASTER_KEY_OUTDATED if the newest DEK has a newer master key than currentVersion() (4a).
   */
  async rotate(tx: Tx, tenantId: string): Promise<number> {
    return guard(() =>
      this.withMaster(async (master) => keyVersionOf(await this.appendDek(tx, tenantId, master))),
    );
  }

  /**
   * Encrypts for `binding` (where the ciphertext is stored) with the newest DEK version. Creates
   * DEK version 1 on first use, appends one after a master key upgrade (4a), and creates the
   * tenant's blind-index root when missing. The input (a real Sensitive holding a Uint8Array of at
   * most MAX_PLAINTEXT_BYTES, a valid binding) is checked first (else CRYPTO_INPUT_INVALID, before
   * any query); the revealed copy is always wiped.
   */
  async encrypt(
    tx: Tx,
    tenantId: string,
    binding: string,
    plaintext: Sensitive<Uint8Array>,
  ): Promise<Buffer> {
    const data: unknown = Sensitive.is(plaintext) ? plaintext.reveal() : undefined;
    if (!types.isUint8Array(data)) throw new CryptoError('CRYPTO_INPUT_INVALID');
    try {
      if (data.length > MAX_PLAINTEXT_BYTES || !validBinding(binding)) {
        throw new CryptoError('CRYPTO_INPUT_INVALID');
      }
      return await guard(async () => {
        const { record, plain } = await this.current(tx, tenantId);
        // A DEK this call appended is used as is: no KeyProvider call while holding the lock.
        const dek = plain ?? (await this.unwrap(tenantId, record));
        try {
          const ctx = { tenantId, binding, keyVersion: record.keyVersion };
          return seal(dek, { purpose: 'data', ...ctx }, data);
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
   * Also CRYPTO_ENVELOPE_MALFORMED, CRYPTO_KEY_VERSION_UNKNOWN, CRYPTO_OPERATION_FAILED (codec),
   * CRYPTO_DEK_UNWRAP_FAILED, CRYPTO_MASTER_KEY_*, CRYPTO_TENANT_*, CRYPTO_KEY_STORE_FAILED.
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
   * Deterministic lookup token (64 hex characters): HMAC-SHA256 over the UTF-8 value, keyed by a
   * purpose-specific key derived from the tenant's independent blind-index root (index-key.ts).
   * Equal values give equal indexes within a tenant and purpose, different ones across tenants;
   * DEK rotation and master-key changes with a retained keyring keep them stable.
   * The value must already be normalized (e.g. E.164 phone): no normalization happens here.
   * Read only (owner decision 1(c) on #43): no lock, no write, works in a READ ONLY transaction. A
   * tenant without an index root (never encrypted nor initialized) gets `null`; callers treat it
   * as "no match" and never store or compare it as an index. A root wrapped by a master key the
   * provider lacks is CRYPTO_MASTER_KEY_UNKNOWN (never null); a damaged root
   * CRYPTO_INDEX_KEY_UNWRAP_FAILED.
   */
  async blindIndex(
    tx: Tx,
    tenantId: string,
    value: Sensitive<string>,
    purpose: BlindIndexPurpose = 'phone',
  ): Promise<string | null> {
    const raw: unknown = Sensitive.is(value) ? value.reveal() : undefined;
    const text = typeof raw === 'string' ? raw : '';
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes === 0 || bytes > MAX_BLIND_INDEX_INPUT_BYTES)
      throw new CryptoError('CRYPTO_INPUT_INVALID');
    return guard(async () => {
      const record = await this.repo.findIndexKey(tx, tenantId);
      if (record === undefined) return null;
      const root = await this.withStoredMaster(record, (master) =>
        openIndexKey(master, tenantId, record),
      );
      try {
        return blindIndexToken(root, tenantId, purpose, text);
      } finally {
        root.fill(0);
      }
    });
  }

  /**
   * The newest DEK visible to this transaction (no lock, never cached), creating what is missing:
   * DEK version 1 when the tenant has none, a new DEK only when keys.currentVersion() is greater
   * than the master key version of the newest DEK (owner 4a on #43, never for an older one), and
   * the index root, never under an older master (4a: CRYPTO_MASTER_KEY_OUTDATED). Steady state is
   * one query (latestVersion also reports the root) and one currentVersion(); the master key is
   * fetched once, before the first lock, and serves both the root and the DEK. Nothing is rewrapped.
   */
  private async current(tx: Tx, tenantId: string): Promise<Dek> {
    const latest = await this.repo.latestVersion(tx, tenantId, true);
    const version = await fromProvider(() => this.keys.currentVersion());
    const reuse = latest !== undefined && version <= latest.masterKeyVersion ? latest : undefined;
    if (reuse?.hasIndexKey) return { record: reuse };
    if (reuse !== undefined && version < reuse.masterKeyVersion) {
      throw new CryptoError('CRYPTO_MASTER_KEY_OUTDATED'); // no root under an older master (4a)
    }
    return this.withMaster(async (master) => {
      const material = latest?.hasIndexKey ? undefined : wrapNewIndexKey(master, tenantId);
      const next = (latest?.keyVersion ?? 0) + 1;
      const dek = reuse
        ? { record: reuse, plain: openOwn(master, tenantId, reuse) }
        : await this.appendDek(tx, tenantId, master, next);
      try {
        if (material !== undefined) await this.repo.createIndexKey(tx, tenantId, material);
      } catch (error) {
        dek.plain?.fill(0);
        throw error;
      }
      return dek;
    }, version);
  }

  /**
   * Adds the next DEK version under the tenant lock, wrapped by `master` (fetched by the caller
   * before the lock); returns it with its plain DEK. Under the lock, rejects with
   * CRYPTO_MASTER_KEY_OUTDATED if the newest DEK has a newer master key (4a). With a number
   * `expected`, a loser that finds the newest DEK under its own master key uses it (unwrapped
   * locally). With 'create', any existing DEK wins whatever its master key, without an unwrap.
   */
  private async appendDek(
    tx: Tx,
    tenantId: string,
    master: MasterKey,
    expected?: number | 'create',
  ): Promise<Dek> {
    let plain: Buffer | undefined;
    try {
      const record = await this.repo.appendVersion(tx, tenantId, async (keyVersion) => {
        // A rejection from build inserts nothing; its only SQL is this read, so the tx stays usable.
        if (keyVersion > 1) {
          const latest = await this.repo.latestVersion(tx, tenantId);
          if (latest === undefined) throw new CryptoError('CRYPTO_KEY_STORE_FAILED');
          if (expected === 'create') throw new ExistingDek(latest);
          const newer = latest.masterKeyVersion - master.version; // > 0: an older process (4a)
          if (newer > 0) throw new CryptoError('CRYPTO_MASTER_KEY_OUTDATED');
          if (newer === 0 && keyVersion !== (expected ?? keyVersion)) throw new ExistingDek(latest);
        }
        plain = randomBytes(KEY_BYTES);
        const ctx = { purpose: 'dek' as const, tenantId, keyVersion };
        const wrappedDek = seal(master.key, { ...ctx, binding: dekBinding(keyVersion) }, plain);
        const dekKcv = dekCheckValue(plain);
        return { masterKeyVersion: master.version, masterKeyKcv: master.kcv, wrappedDek, dekKcv };
      });
      return { record, plain: plain! };
    } catch (error) {
      plain?.fill(0);
      if (!(error instanceof ExistingDek)) throw error;
      const { record } = error;
      if (expected === 'create') return { record };
      return { record, plain: openOwn(master, tenantId, record) };
    }
  }

  /**
   * Runs `work` with the master key of version `at` (default: keys.currentVersion()), its provider KCV
   * and the key checked against that KCV, fetched before `work` takes any lock; zeroed afterwards.
   */
  private async withMaster<T>(work: (m: MasterKey) => T | Promise<T>, at?: number): Promise<T> {
    const version = at ?? (await fromProvider(() => this.keys.currentVersion()));
    const kcv = await this.fingerprint(version);
    const key = await this.masterKey(version);
    try {
      if (keyCheckValue(key) !== kcv) throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
      return await work({ version, kcv, key });
    } finally {
      key.fill(0);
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
  private unwrap(tenantId: string, record: TenantKeyRecord): Promise<Buffer> {
    return openStoredDek(
      {
        currentVersion: () => this.keys.currentVersion(),
        masterKey: (v) => fromProvider(() => this.keys.masterKey(v)),
        fingerprint: (v) => fromProvider(() => this.keys.fingerprint(v)),
      },
      tenantId,
      record,
    );
  }

  /**
   * Runs `work` with the master key that wrapped a stored key (`record`), after checking the
   * provider's fingerprint and the key itself against the stored KCV; the key is zeroed afterwards.
   */
  private async withStoredMaster<T>(
    record: { masterKeyVersion: number; masterKeyKcv: string },
    work: (master: Buffer) => T,
  ): Promise<T> {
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
      return work(master);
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
    const ctx = { purpose: 'dek' as const, tenantId, binding: dekBinding(keyVersion) };
    const dek = open(master, ctx, wrappedDek);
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

/** The plain DEK of `record`, wrapped under `master` itself (same KCV, else MASTER_KEY_MISMATCH). */
function openOwn(master: MasterKey, tenantId: string, record: TenantKeyRecord): Buffer {
  if (record.masterKeyKcv !== master.kcv) throw new CryptoError('CRYPTO_MASTER_KEY_MISMATCH');
  return unwrapWith(master.key, tenantId, record);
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
  TENANT_KEY_MASTER_OUTDATED: 'CRYPTO_MASTER_KEY_OUTDATED', // 4a: older than the newest DEK's master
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
    const known = [CryptoError, KeyProviderError, TenantKeyError, DbAccessError];
    throw known.some((type) => error instanceof type)
      ? error
      : new CryptoError('CRYPTO_KEY_PROVIDER_FAILED');
  }
}
