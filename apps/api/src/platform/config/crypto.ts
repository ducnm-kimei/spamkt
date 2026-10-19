// Master-key configuration for envelope encryption (architecture.md §8 decision 8, CLAUDE.md
// invariant 7). The only place in the API that reads the master key, from the environment or from a
// secret file; platform/crypto receives it through ApiConfig.crypto (KeyProvider).
//
// Variables (empty = unset, as for every other variable):
//   CRYPTO_MASTER_KEY          canonical base64 of exactly 32 random bytes (`openssl rand -base64 32`)
//   CRYPTO_MASTER_KEY_FILE     path of a file holding that base64 value (Docker/Compose secrets)
//   CRYPTO_MASTER_KEY_VERSION  positive integer identifying the master key; required in production
//                              (dev/test default 1), so a replaced key is never silently "version 1"
// Surrounding whitespace, such as a trailing newline, is ignored for both sources.
// Exactly one key source must be set. Setting both is always refused (no silent precedence). Only an
// explicit NODE_ENV=development|test falls back to DEV_MASTER_KEY when neither is set, and production
// refuses that publicly known key even when it is configured explicitly.
//
// Errors name variables only: never the value, the file contents, or the underlying fs error (its
// message and path could end up in logs).
//
// What is and is not protected: the key is kept out of logs, serialisation and child processes (the
// env var is removed after loading, config.module.ts), and callers get copies. It is not wiped from
// memory: the decoded key lives for the process lifetime and JS strings cannot be zeroed, so no
// fill(0) is attempted here.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';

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
      readonly missingOneOf: string[][];
    };

export const MASTER_KEY_BYTES = 32;
/** The largest version a four-byte unsigned envelope header can carry. */
const MAX_VERSION = 0xff_ff_ff_ff;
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
  .regex(/^[1-9]\d{0,9}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(MAX_VERSION));

/** Reads a small secret file; undefined on any failure, so no fs message or path is propagated. */
function readKeyFile(path: string): string | undefined {
  let fd: number | undefined;
  try {
    // Non-blocking open: a FIFO at the path must not hang startup (regular files are unaffected).
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return length > MAX_KEY_FILE_BYTES ? undefined : buffer.toString('utf8', 0, length);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Decodes the canonical text (surrounding whitespace ignored) to the key, decoding only once. */
function decodeKey(raw: string, production: boolean): Buffer | undefined {
  const text = raw.trim();
  if (!KEY_PATTERN.test(text)) return undefined;
  const key = Buffer.from(text, 'base64');
  // Node's decoder ignores non-zero padding bits; refuse such aliases of another key's text.
  if (key.length !== MASTER_KEY_BYTES || key.toString('base64') !== text) return undefined;
  if (production && text === DEV_MASTER_KEY) return undefined;
  return key;
}

/**
 * Parses the master-key variables of an already normalised environment (empty values removed).
 * Returns variable names on failure, never values, so loadApiConfig can report every problem at once.
 */
export function parseCryptoConfig(env: Env, production: boolean): CryptoConfigResult {
  const missing: string[] = [];
  const invalid: string[] = [];
  const missingOneOf: string[][] = [];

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
  if (inline !== undefined && file !== undefined) {
    invalid.push(KEY, KEY_FILE); // conflicting sources
  } else if (inline !== undefined) {
    key = decodeKey(inline, production);
    if (key === undefined) invalid.push(KEY);
  } else if (file !== undefined) {
    const text = readKeyFile(file);
    key = text === undefined ? undefined : decodeKey(text, production);
    if (key === undefined) invalid.push(KEY_FILE);
  } else if (production) {
    missingOneOf.push([KEY, KEY_FILE]);
  } else {
    key = Buffer.from(DEV_MASTER_KEY, 'base64');
  }

  if (key === undefined || missing.length > 0 || invalid.length > 0) {
    return { ok: false, missing, invalid, missingOneOf };
  }
  const material = key;
  return {
    ok: true,
    value: Object.freeze({ masterKeyVersion, masterKey: () => Buffer.from(material) }),
  };
}
