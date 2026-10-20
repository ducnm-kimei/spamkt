// Encryption of the development Zalo credential files (invariant 7; owner decision 1(a) on #57):
// AES-256-GCM under one key read from the gateway's secret file ZALO_CREDENTIALS_KEY_FILE. The
// gateway has no DB, so there is no per-tenant DEK, only this minimal KeyProvider. The API's
// envelope codec imports the API's DB layer, so this is a small local codec in the same style:
//
//   "SPZC" || format (1 byte, 1) || nonce (12 bytes, random) || ciphertext || tag (16 bytes)
//
// The AAD is the length-prefixed list ['spamkt-zalo-credentials-v1', tenantId, channelAccountId]
// (lowercase UUIDs), so a file copied to another account or tenant fails authentication.
// Errors carry a code only: never the key, the key file's contents, its path or an OpenSSL error.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

export const KEY_BYTES = 32;
const HEADER = Buffer.from([0x53, 0x50, 0x5a, 0x43, 1]); // "SPZC", format 1
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** Bytes a sealed file adds to its plaintext. */
export const SEAL_OVERHEAD = HEADER.length + NONCE_BYTES + TAG_BYTES;
/** One base64 line (`openssl rand -base64 32`); anything much larger is not a key file. */
const MAX_KEY_FILE_BYTES = 1024;
/** Canonical base64 of 32 bytes: 43 characters plus one '='. */
const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

export type CredentialKeyCode =
  'CREDENTIALS_KEY_MISSING' | 'CREDENTIALS_KEY_INVALID' | 'CREDENTIALS_KEY_UNREADABLE';

export class CredentialKeyError extends Error {
  override readonly name = 'CredentialKeyError';

  constructor(readonly code: CredentialKeyCode) {
    super(`Zalo credential key: ${code}`);
  }
}

/** Where the store gets its key: a fresh copy per call, which the caller zeroes after use. */
export interface CredentialKeyProvider {
  /** False when no key file is configured at all: the store then has nothing to load (QR login). */
  readonly configured: boolean;
  key(): Buffer;
}

/**
 * The key file's 32 bytes, or why not: a regular file (FIFOs do not block), at most 1 KiB, with no
 * group or other permission (0600/0400, like the sealed files), holding canonical base64
 * (surrounding whitespace ignored). Every buffer that held key text or a rejected key is zeroed.
 */
function readKeyFile(path: string): Buffer | CredentialKeyCode {
  const text = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0) return 'CREDENTIALS_KEY_INVALID';
    // A read may return less than asked: read to EOF, stopping one byte past the cap.
    let length = 0;
    while (length < text.length) {
      const n = readSync(fd, text, length, text.length - length, length);
      if (n === 0) break;
      length += n;
    }
    if (length > MAX_KEY_FILE_BYTES) return 'CREDENTIALS_KEY_INVALID';
    const trimmed = text.toString('latin1', 0, length).trim();
    if (!KEY_PATTERN.test(trimmed)) return 'CREDENTIALS_KEY_INVALID';
    const key = Buffer.alloc(KEY_BYTES); // unpooled: holds the key and nothing else
    // Node's decoder ignores non-zero padding bits; refuse such aliases of another key's text.
    if (key.write(trimmed, 'base64') !== KEY_BYTES || key.toString('base64') !== trimmed) {
      key.fill(0);
      return 'CREDENTIALS_KEY_INVALID';
    }
    return key;
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') return 'CREDENTIALS_KEY_MISSING';
    // Mode or owner of the mounted secret, not its contents: a different fix.
    if (code === 'EACCES' || code === 'EPERM') return 'CREDENTIALS_KEY_UNREADABLE';
    return 'CREDENTIALS_KEY_INVALID';
  } finally {
    text.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

/** Reads the key file once (null path: no key configured); key() throws when there is none. */
export function fileKeyProvider(path: string | null): CredentialKeyProvider {
  const loaded = path === null ? 'CREDENTIALS_KEY_MISSING' : readKeyFile(path);
  return Object.freeze({
    configured: path !== null,
    key(): Buffer {
      if (typeof loaded === 'string') throw new CredentialKeyError(loaded);
      const copy = Buffer.alloc(KEY_BYTES);
      copy.set(loaded);
      return copy;
    },
  });
}

export interface SealScope {
  readonly tenantId: string;
  readonly channelAccountId: string;
}

function aad({ tenantId, channelAccountId }: SealScope): Buffer {
  const parts = [
    'spamkt-zalo-credentials-v1',
    tenantId.toLowerCase(),
    channelAccountId.toLowerCase(),
  ];
  return Buffer.concat(
    parts.flatMap((part) => {
      const bytes = Buffer.from(part, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length, 0);
      return [length, bytes];
    }),
  );
}

/** Encrypts `plaintext` for `scope` under `key` with a fresh random nonce. */
export function sealCredentials(key: Buffer, scope: SealScope, plaintext: Buffer): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(scope));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([HEADER, nonce, body, cipher.getAuthTag()]);
}

/**
 * The plaintext of a sealed file of `scope`, or null when it is malformed or fails authentication
 * (wrong key, tampered, or sealed for another account); no unauthenticated byte is returned.
 */
export function openCredentials(key: Buffer, scope: SealScope, sealed: Buffer): Buffer | null {
  if (sealed.length < SEAL_OVERHEAD || !sealed.subarray(0, HEADER.length).equals(HEADER)) {
    return null;
  }
  const tagStart = sealed.length - TAG_BYTES;
  let plaintext: Buffer | undefined;
  try {
    const nonce = sealed.subarray(HEADER.length, HEADER.length + NONCE_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(scope));
    decipher.setAuthTag(sealed.subarray(tagStart));
    plaintext = decipher.update(sealed.subarray(HEADER.length + NONCE_BYTES, tagStart));
    decipher.final(); // GCM: no bytes, only the tag check
    return plaintext;
  } catch {
    plaintext?.fill(0); // unauthenticated plaintext never outlives a failed final()
    return null;
  }
}
