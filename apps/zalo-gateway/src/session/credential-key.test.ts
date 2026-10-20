// The dev credential key file (perms, size, canonical base64) and the sealed-file codec.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CredentialKeyError,
  fileKeyProvider,
  openCredentials,
  SEAL_OVERHEAD,
  sealCredentials,
} from './credential-key.js';

/** When set, every readSync returns at most this many bytes (a filesystem with short reads). */
const short = vi.hoisted(() => ({ max: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const readSync = (fd: number, buffer: Buffer, offset: number, length: number, pos: number) =>
    fs.readSync(fd, buffer, offset, short.max ? Math.min(length, short.max) : length, pos);
  return { ...fs, readSync };
});

const T = '0199f000-0000-7000-8000-000000000001';
const T2 = '0199f000-0000-7000-8000-000000000002';
const A = '0199f000-0000-7000-8000-0000000000a1';
const B = '0199f000-0000-7000-8000-0000000000b2';
const SCOPE = { tenantId: T, channelAccountId: A };
const KEY = randomBytes(32);
const KEY_TEXT = KEY.toString('base64');

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zalokey-'));
  path = join(dir, 'zalo_credentials_key');
});
afterEach(async () => {
  short.max = 0;
  await rm(dir, { recursive: true, force: true });
});

/** The code key() throws; the error never names the key text or the path. */
function keyError(provider: { key(): Buffer }): string {
  try {
    provider.key();
  } catch (err) {
    expect(err).toBeInstanceOf(CredentialKeyError);
    const text = `${String(err)} ${JSON.stringify(err)} ${(err as Error).stack}`;
    expect(text).not.toContain(KEY_TEXT);
    expect(text).not.toContain(dir);
    return (err as CredentialKeyError).code;
  }
  throw new Error('expected a CredentialKeyError');
}

describe('fileKeyProvider', () => {
  it('reads canonical base64 of 32 bytes (trailing newline ignored), as fresh copies', async () => {
    await writeFile(path, `${KEY_TEXT}\n`, { mode: 0o600 });
    const provider = fileKeyProvider(path);
    const first = provider.key();
    expect(first.equals(KEY)).toBe(true);
    first.fill(0); // the store zeroes its copy after use
    expect(provider.key().equals(KEY)).toBe(true);
    expect(JSON.stringify(provider)).not.toContain(KEY_TEXT);
  });

  it('reads the key once: a later change of the file does not change it', async () => {
    await writeFile(path, KEY_TEXT, { mode: 0o600 });
    const provider = fileKeyProvider(path);
    await writeFile(path, randomBytes(32).toString('base64'));
    expect(provider.key().equals(KEY)).toBe(true);
  });

  it('reads to the end when the filesystem returns short reads', async () => {
    await writeFile(path, `\n  ${KEY_TEXT}\n`, { mode: 0o600 });
    short.max = 5;
    const provider = fileKeyProvider(path);
    short.max = 0;
    expect(provider.key().equals(KEY)).toBe(true);
    await writeFile(path, `${KEY_TEXT}${' '.repeat(1024)}`, { mode: 0o600 });
    short.max = 7; // still stops past 1 KiB
    expect(keyError(fileKeyProvider(path))).toBe('CREDENTIALS_KEY_INVALID');
  });

  it('has no key when none is configured or the file does not exist', () => {
    const none = fileKeyProvider(null);
    expect(none.configured).toBe(false);
    expect(keyError(none)).toBe('CREDENTIALS_KEY_MISSING');
    const absent = fileKeyProvider(path);
    expect(absent.configured).toBe(true); // configured but missing: the store reports it
    expect(keyError(absent)).toBe('CREDENTIALS_KEY_MISSING');
  });

  it.skipIf(process.getuid?.() === 0)(
    'reports a key file it may not open as unreadable',
    async () => {
      await writeFile(path, KEY_TEXT, { mode: 0o600 });
      await chmod(path, 0o000);
      expect(keyError(fileKeyProvider(path))).toBe('CREDENTIALS_KEY_UNREADABLE');
    },
  );

  // An alias of KEY_TEXT: the last character differs only in padding bits Node ignores.
  const last = KEY_TEXT[42]!;
  const alias = 'AEIMQUYcgkosw048'.includes(last)
    ? `${KEY_TEXT.slice(0, 42)}${String.fromCharCode(last.charCodeAt(0) + 1)}=`
    : null;

  it.each([
    ['too short', randomBytes(16).toString('base64')],
    ['too long', randomBytes(33).toString('base64')],
    ['not base64', `${'!'.repeat(43)}=`],
    ['hex instead of base64', KEY.toString('hex')],
    ['over 1 KiB', `${KEY_TEXT}${' '.repeat(1024)}`],
    ['empty', ''],
    ...(alias ? [['a non-canonical alias of a key', alias]] : []),
  ])('refuses a key file that is %s', async (_, text) => {
    await writeFile(path, text!, { mode: 0o600 });
    expect(keyError(fileKeyProvider(path))).toBe('CREDENTIALS_KEY_INVALID');
  });

  it.each([
    ['group-readable (0640)', 0o640],
    ['world-readable', 0o604],
    ['group-writable', 0o620],
    ['world-writable', 0o602],
  ])('refuses a %s key file', async (_, mode) => {
    await writeFile(path, KEY_TEXT);
    await chmod(path, mode);
    expect(keyError(fileKeyProvider(path))).toBe('CREDENTIALS_KEY_INVALID');
  });

  it('refuses a directory or a FIFO (without blocking)', async () => {
    await mkdir(path);
    expect(keyError(fileKeyProvider(path))).toBe('CREDENTIALS_KEY_INVALID');
    await rm(path, { recursive: true });
    execFileSync('mkfifo', ['-m', '600', path]);
    expect(keyError(fileKeyProvider(path))).toBe('CREDENTIALS_KEY_INVALID');
  });
});

describe('sealCredentials / openCredentials', () => {
  const body = Buffer.from('{"cookie":"COOKIE-SENTINEL"}');

  it('round-trips, with a fresh nonce each time and a fixed overhead', () => {
    const one = sealCredentials(KEY, SCOPE, body);
    const two = sealCredentials(KEY, SCOPE, body);
    expect(one.equals(two)).toBe(false);
    expect(one.length).toBe(body.length + SEAL_OVERHEAD);
    expect(one.includes('COOKIE-SENTINEL')).toBe(false);
    expect(openCredentials(KEY, SCOPE, one)?.equals(body)).toBe(true);
  });

  it('binds the account and the tenant (whatever their case) and the key', () => {
    const box = sealCredentials(KEY, SCOPE, body);
    const upper = { tenantId: T.toUpperCase(), channelAccountId: A.toUpperCase() };
    expect(openCredentials(KEY, upper, box)?.equals(body)).toBe(true);
    expect(openCredentials(KEY, { tenantId: T, channelAccountId: B }, box)).toBeNull();
    expect(openCredentials(KEY, { tenantId: T2, channelAccountId: A }, box)).toBeNull();
    expect(openCredentials(randomBytes(32), SCOPE, box)).toBeNull();
  });
});
