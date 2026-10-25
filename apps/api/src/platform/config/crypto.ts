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
//   CRYPTO_MASTER_KEYRING_FILE optional path of a file holding the RETAINED older master keys, a JSON
//                              object {"<version>": "<canonical base64 key>", ...}: every version lower
//                              than CRYPTO_MASTER_KEY_VERSION, at most MAX_KEYRING_ENTRIES, no duplicate
//                              names, no key byte-equal to another or to the current key. Those keys only unwrap data keys stored under them; new keys are
//                              always wrapped with the current key. File only (no inline form), in
//                              every environment; production refuses the dev key in it too. The
//                              procedure is in docs/plan/crypto-key-lifecycle.md.
// Surrounding whitespace, such as a trailing newline, is ignored for all variables (file paths too).
// Production requires CRYPTO_MASTER_KEY_FILE: an inline value would show in `docker inspect` and
// /proc/<pid>/environ. In development/test at most one source may be set (both is refused, no silent
// precedence), and when neither is set the key falls back to DEV_MASTER_KEY. Production refuses that
// publicly known key even from a file.
//
// Errors name variables only: never the value, the file contents, or the underlying fs error (its
// message and path could end up in logs).
//
// What is and is not protected: the keys are kept out of logs and serialisation, callers get copies,
// and every key Buffer is its own 32-byte allocation (never a slice of Node's shared Buffer pool, so
// `key.buffer` holds the key and nothing else). The inline variable is removed from process.env
// on every load, successful or not (config.module.ts). The decoded keys (current and retained) are
// not wiped from memory: they live for the process lifetime, and JS strings (the file text, the
// JSON.parse result) cannot be zeroed. Keys decoded by a failed load are zeroed.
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
  /** Versions of the retained older master keys (CRYPTO_MASTER_KEYRING_FILE), ascending; often []. */
  readonly historicalMasterKeyVersions: readonly number[];
  /**
   * The retained master key of an older `version`, as a fresh copy (like masterKey), or undefined
   * when the keyring does not hold that version. Never the current key.
   */
  readonly historicalMasterKey: (version: number) => Buffer | undefined;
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
/** Most retained master versions a keyring may hold; a real deployment needs a handful. */
export const MAX_KEYRING_ENTRIES = 64;
/** Room for MAX_KEYRING_ENTRIES pretty-printed entries (about 60 bytes each). */
const MAX_KEYRING_FILE_BYTES = 8192;

/**
 * DEV ONLY, publicly known (it is in this repository): base64 of the ASCII text
 * "DEV-ONLY-spamkt-master-key-00000". Never protects real data; refused in production.
 */
export const DEV_MASTER_KEY = 'REVWLU9OTFktc3BhbWt0LW1hc3Rlci1rZXktMDAwMDA=';

/**
 * DEV ONLY, publicly known: base64 of the ASCII text "DEV-ONLY-spamkt-platform-totp-00", the
 * development fallback of the platform TOTP key (platform-auth.ts, S1-15f). Refused in production.
 */
export const DEV_PLATFORM_TOTP_KEY = 'REVWLU9OTFktc3BhbWt0LXBsYXRmb3JtLXRvdHAtMDA=';

/** Every publicly known dev key: production refuses each one for every key setting and keyring. */
const PUBLIC_DEV_KEYS: ReadonlySet<string> = new Set([DEV_MASTER_KEY, DEV_PLATFORM_TOTP_KEY]);
/** Whether `text` (surrounding whitespace ignored) is one of the public dev keys. */
export const isPublicDevKey = (text: string): boolean => PUBLIC_DEV_KEYS.has(text.trim());

const KEY = 'CRYPTO_MASTER_KEY';
const KEY_FILE = 'CRYPTO_MASTER_KEY_FILE';
const VERSION = 'CRYPTO_MASTER_KEY_VERSION';
const KEYRING_FILE = 'CRYPTO_MASTER_KEYRING_FILE';

/** Canonical base64 of 32 bytes: 43 characters plus one '='. */
const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

/** Version names as written by people: no sign, no leading zero, no exponent. */
const VERSION_PATTERN = /^[1-9]\d{0,9}$/;

/** The keyring object; key values are checked again (decoded, canonical) by decodeKey. */
const keyringSchema = z
  .record(z.string().regex(VERSION_PATTERN), z.string().regex(KEY_PATTERN))
  .refine((map) => {
    const size = Object.keys(map).length;
    return size >= 1 && size <= MAX_KEYRING_ENTRIES;
  });

/** A key version as written by people (1..int4 max); also the platform TOTP key's (S1-15f). */
export const versionSchema = z
  .string()
  .trim()
  .regex(VERSION_PATTERN)
  .transform(Number)
  .pipe(z.number().int().min(1).max(MAX_MASTER_KEY_VERSION));

/** A copy in its own 32-byte allocation (Buffer.alloc never uses the shared pool). */
export function copyKey(source: Uint8Array): Buffer {
  const copy = Buffer.alloc(MASTER_KEY_BYTES);
  copy.set(source);
  return copy;
}

/** A bounded file read: the text, or why it failed (no fs message or path). */
export type BoundedFileRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly failure: 'unreadable' | 'too-large' };

/**
 * Reads a file of at most `maxBytes`: 'unreadable' when it is missing, not a regular file or cannot
 * be read, 'too-large' past the bound. No fs message or path is propagated.
 */
export function readBoundedFile(path: string, maxBytes: number): BoundedFileRead {
  let fd: number | undefined;
  const buffer = Buffer.alloc(maxBytes + 1);
  try {
    // Non-blocking open: a FIFO at the path must not hang startup (regular files are unaffected).
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return { ok: false, failure: 'unreadable' };
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return length > maxBytes
      ? { ok: false, failure: 'too-large' }
      : { ok: true, text: buffer.toString('utf8', 0, length) };
  } catch {
    return { ok: false, failure: 'unreadable' };
  } finally {
    buffer.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Reads a small secret file; undefined on any failure, so no fs message or path is propagated.
 * Shared with push.ts (VAPID private key).
 */
export function readSecretFile(path: string, maxBytes = MAX_KEY_FILE_BYTES): string | undefined {
  const read = readBoundedFile(path, maxBytes);
  return read.ok ? read.text : undefined;
}

/** Decodes the canonical text (surrounding whitespace ignored) to the key, decoding only once.
 * Production refuses every public dev key. Also the platform TOTP key's (S1-15f). */
export function decodeKey(raw: string, production: boolean): Buffer | undefined {
  const text = raw.trim();
  if (!KEY_PATTERN.test(text)) return undefined;
  if (production && PUBLIC_DEV_KEYS.has(text)) return undefined;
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
 * Whether a name occurs twice anywhere in `text`, valid JSON (JSON.parse silently keeps the last of
 * duplicate names). Scans every string token in order, so a quote inside a string never desynchronises
 * the scan whatever the values contain; names are compared decoded ("\u0031" is "1").
 */
function hasDuplicateName(text: string): boolean {
  const names = new Set<string>();
  for (const [, token, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?/g)) {
    if (token === undefined || colon === undefined) continue; // a value, not a name
    const name = JSON.parse(token) as string;
    if (names.has(name)) return true;
    names.add(name);
  }
  return false;
}

/**
 * Reads the keyring file: every entry must be an older version than `current` with a valid key.
 * Undefined on any failure, after zeroing the keys already decoded (all or nothing). Also the
 * platform TOTP keyring's (S1-15f).
 */
export function readKeyring(
  path: string,
  current: number,
  production: boolean,
): Map<number, Buffer> | undefined {
  const text = readSecretFile(path, MAX_KEYRING_FILE_BYTES);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined; // the SyntaxError message quotes the file contents
  }
  const parsed = keyringSchema.safeParse(json);
  if (!parsed.success || hasDuplicateName(text)) return undefined;
  // Version names are canonical integer keys, so Object.entries lists them in ascending order.
  const entries = Object.entries(parsed.data);
  const keyring = new Map<number, Buffer>();
  for (const [name, value] of entries) {
    const version = Number(name);
    // Only older versions: the current one has its own source, a newer one is not deployed yet.
    const key = version < current ? decodeKey(value, production) : undefined;
    if (key === undefined) {
      for (const decoded of keyring.values()) decoded.fill(0);
      return undefined;
    }
    keyring.set(version, key);
  }
  return keyring;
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
  const file = env[KEY_FILE]?.trim() || undefined;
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

  let keyring: Map<number, Buffer> | undefined = new Map();
  const keyringFile = env[KEYRING_FILE]?.trim() || undefined;
  // Checked against the current version only when that version is itself valid.
  if (keyringFile !== undefined && !missing.includes(VERSION) && !invalid.includes(VERSION)) {
    keyring = readKeyring(keyringFile, masterKeyVersion, production);
    // A retained key equal to another or to the current one means the material was mixed up.
    const keys = [...(keyring?.values() ?? []), ...(key === undefined ? [] : [key])];
    if (keys.some((a, i) => keys.slice(i + 1).some((b) => a.equals(b)))) {
      for (const historical of keyring?.values() ?? []) historical.fill(0);
      keyring = undefined;
    }
    if (keyring === undefined) invalid.push(KEYRING_FILE);
  }

  if (key === undefined || keyring === undefined || missing.length > 0 || invalid.length > 0) {
    key?.fill(0);
    for (const historical of keyring?.values() ?? []) historical.fill(0);
    return { ok: false, missing, invalid, reasons };
  }
  const material = key;
  const retained = keyring;
  return {
    ok: true,
    value: Object.freeze({
      masterKeyVersion,
      masterKey: () => copyKey(material),
      historicalMasterKeyVersions: Object.freeze([...retained.keys()]),
      historicalMasterKey: (version: number) => {
        const historical = retained.get(version);
        return historical === undefined ? undefined : copyKey(historical);
      },
    }),
  };
}
