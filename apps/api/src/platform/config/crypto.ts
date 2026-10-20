// Master-key configuration for envelope encryption (architecture.md §8 decision 8, CLAUDE.md
// invariant 7). The only place in the API that reads the master key, from the environment or from a
// secret file; platform/crypto receives it through ApiConfig.crypto (KeyProvider).
//
// Variables (empty = unset, as for every other variable):
//   CRYPTO_MASTER_KEY          canonical base64 of exactly 32 random bytes (`openssl rand -base64 32`);
//                              development/test only: production refuses it outright
//   CRYPTO_MASTER_KEY_FILE     path of a file holding that base64 value (Docker/Compose secrets); the
//                              only key source production accepts
//   CRYPTO_MASTER_KEY_VERSION  integer 1..2147483647 identifying the master key; required in production
//                              (dev/test default 1), so a replaced key is never silently "version 1"
// Surrounding whitespace, such as a trailing newline, is ignored for all three variables.
// Production requires CRYPTO_MASTER_KEY_FILE: an inline value would show in `docker inspect` and
// /proc/<pid>/environ. In development/test at most one source may be set (both is refused, no silent
// precedence), and when neither is set the key falls back to DEV_MASTER_KEY. Production refuses that
// publicly known key even from a file.
//
// Errors name variables only: never the value, the file contents, or the underlying fs error (its
// message and path could end up in logs).
//
// What is and is not protected: the key is kept out of logs and serialisation, callers get copies,
// and every key Buffer is its own 32-byte allocation (never a slice of Node's shared Buffer pool, so
// `key.buffer` holds the key and nothing else). The inline variable is removed from process.env
// on every load, successful or not (config.module.ts). The decoded key is not wiped from memory: it lives for the
// process lifetime and JS strings cannot be zeroed.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';
import type { LogConfigReason } from '@spamkt/logger';

type Env = Readonly<Record<string, string | undefined>>;

export interface ApiCryptoConfig {
  /** Identifies the master key that wraps tenant data keys; recorded with each wrapped key. */
  readonly masterKeyVersion: number;
  /**
   * The 32-byte master key, as a fresh copy on every call. A function, like database.password:
   * copies, spreads, JSON.stringify, util.inspect and loggers never contain the key itself.
   */
  readonly masterKey: () => Buffer;
}

export type CryptoConfigResult =
  | { readonly ok: true; readonly value: ApiCryptoConfig }
  | {
      readonly ok: false;
      readonly missing: string[];
      readonly invalid: string[];
      /** Groups of variables of which exactly one must be set, but none is. */
      /** Why a variable is invalid, when the name alone does not say it (never a value). */
      readonly reasons: Readonly<Record<string, LogConfigReason>>;
    };

export const MASTER_KEY_BYTES = 32;
/**
 * The largest master-key version: int4 max, the range of tenant_encryption_keys.master_key_version
 * (it also fits the four-byte envelope header). A larger version would pass config and then fail
 * every DEK write.
 */
export const MAX_MASTER_KEY_VERSION = 2_147_483_647;
/** A key file is one base64 line; anything much larger is not a key file. */
const MAX_KEY_FILE_BYTES = 1024;

/**
 * DEV ONLY, publicly known (it is in this repository): base64 of the ASCII text
 * "DEV-ONLY-spamkt-master-key-00000". Never protects real data; refused in production.
 */
export const DEV_MASTER_KEY = 'REVWLU9OTFktc3BhbWt0LW1hc3Rlci1rZXktMDAwMDA=';

const KEY = 'CRYPTO_MASTER_KEY';
const KEY_FILE = 'CRYPTO_MASTER_KEY_FILE';
const VERSION = 'CRYPTO_MASTER_KEY_VERSION';

/** Canonical base64 of 32 bytes: 43 characters plus one '='. */
const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

const versionSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d{0,9}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(MAX_MASTER_KEY_VERSION));

/** A copy in its own 32-byte allocation (Buffer.alloc never uses the shared pool). */
function copyKey(source: Uint8Array): Buffer {
  const copy = Buffer.alloc(MASTER_KEY_BYTES);
  copy.set(source);
  return copy;
}

/**
 * Reads a small secret file; undefined on any failure, so no fs message or path is propagated.
 * Shared with push.ts (VAPID private key).
 */
export function readSecretFile(path: string): string | undefined {
  let fd: number | undefined;
  const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
  try {
    // Non-blocking open: a FIFO at the path must not hang startup (regular files are unaffected).
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return length > MAX_KEY_FILE_BYTES ? undefined : buffer.toString('utf8', 0, length);
  } catch {
    return undefined;
  } finally {
    buffer.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

/** Decodes the canonical text (surrounding whitespace ignored) to the key, decoding only once. */
function decodeKey(raw: string, production: boolean): Buffer | undefined {
  const text = raw.trim();
  if (!KEY_PATTERN.test(text)) return undefined;
  if (production && text === DEV_MASTER_KEY) return undefined;
  // Decoded straight into an unpooled 32-byte Buffer (Buffer.from(text, 'base64') would be pooled).
  const key = Buffer.alloc(MASTER_KEY_BYTES);
  const length = key.write(text, 'base64');
  // Node's decoder ignores non-zero padding bits; refuse such aliases of another key's text.
  if (length !== MASTER_KEY_BYTES || key.toString('base64') !== text) {
    key.fill(0);
    return undefined;
  }
  return key;
}

/**
 * Parses the master-key variables of an already normalised environment (empty values removed).
 * Returns variable names on failure, never values, so loadApiConfig can report every problem at once.
 */
export function parseCryptoConfig(env: Env, production: boolean): CryptoConfigResult {
  const missing: string[] = [];
  const invalid: string[] = [];
  const reasons: Record<string, LogConfigReason> = {};

  let masterKeyVersion = 1;
  if (env[VERSION] !== undefined) {
    const version = versionSchema.safeParse(env[VERSION]);
    if (version.success) masterKeyVersion = version.data;
    else invalid.push(VERSION);
  } else if (production) {
    missing.push(VERSION);
  }

  let key: Buffer | undefined;
  const inline = env[KEY];
  const file = env[KEY_FILE];
  if (production && inline !== undefined) {
    invalid.push(KEY);
    reasons[KEY] = `production accepts only ${KEY_FILE}`;
  } else if (inline !== undefined && file !== undefined) {
    invalid.push(KEY, KEY_FILE); // conflicting sources
  } else if (inline !== undefined) {
    key = decodeKey(inline, production);
    if (key === undefined) invalid.push(KEY);
  } else if (file !== undefined) {
    const text = readSecretFile(file);
    key = text === undefined ? undefined : decodeKey(text, production);
    if (key === undefined) invalid.push(KEY_FILE);
  } else if (production) {
    missing.push(KEY_FILE);
  } else {
    key = decodeKey(DEV_MASTER_KEY, false);
  }

  if (key === undefined || missing.length > 0 || invalid.length > 0) {
    key?.fill(0);
    return { ok: false, missing, invalid, reasons };
  }
  const material = key;
  return {
    ok: true,
    value: Object.freeze({ masterKeyVersion, masterKey: () => copyKey(material) }),
  };
}
