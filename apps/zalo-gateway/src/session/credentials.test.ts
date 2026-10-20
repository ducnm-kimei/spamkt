// Development credential files and the IPC that carries credentials: AES-256-GCM sealed per
// account, atomic 0600 writes, safe per-account paths, scope checks, and credentials that never
// ride on a public status.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fstatSync } from 'node:fs';
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadGatewayConfig } from '../config.js';
import {
  type CredentialKeyProvider,
  fileKeyProvider,
  openCredentials,
  sealCredentials,
} from './credential-key.js';
import { CredentialStoreError, DevCredentialStore, type ZaloCredentials } from './credentials.js';
import { assertIpcScope, IpcError, parseChildMessage, parseSupervisorMessage } from './ipc.js';

const T = '0199f000-0000-7000-8000-000000000001';
const T2 = '0199f000-0000-7000-8000-000000000002';
const A = '0199f000-0000-7000-8000-0000000000a1';
const B = '0199f000-0000-7000-8000-0000000000b2';
const SCOPE = { tenantId: T, channelAccountId: A };
const CREDS: ZaloCredentials = {
  imei: 'IMEI-SENTINEL',
  userAgent: 'Mozilla/5.0 test',
  cookie: [{ key: 'zpw_sek', value: 'COOKIE-SENTINEL', domain: 'chat.zalo.me' }],
};
const SECRETS = ['IMEI-SENTINEL', 'COOKIE-SENTINEL', 'zpw_sek'];
const KEY = randomBytes(32);
/** Every key copy handed to the store, to check that it zeroes them after use. */
let handed: Buffer[];
const keys: CredentialKeyProvider = {
  configured: true,
  key: () => {
    const copy = Buffer.from(KEY);
    handed.push(copy);
    return copy;
  },
};

let dataDir: string;
let store: DevCredentialStore;
const fileOf = (id: string) => join(dataDir, 'sessions', `${id}.enc`);
const sealed = (body: string, scope = SCOPE) => sealCredentials(KEY, scope, Buffer.from(body));
const mode = async (path: string) => (await stat(path)).mode & 0o777;

async function rejection(promise: Promise<unknown>): Promise<CredentialStoreError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CredentialStoreError);
  const text = `${String(err)} ${JSON.stringify(err)} ${(err as Error).stack}`;
  for (const s of [...SECRETS, dataDir]) expect(text).not.toContain(s);
  // A cause is only ever a filesystem error: never the file contents (JSON parse errors quote them).
  expect(String((err as Error).cause ?? '')).not.toMatch(/SENTINEL|zpw_sek/);
  return err as CredentialStoreError;
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'zalodata-'));
  handed = [];
  store = new DevCredentialStore(dataDir, keys);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dataDir, { recursive: true, force: true });
});

/** FileHandle.prototype, to spy on read/sync of the handles the store opens. */
async function fileHandleProto(): Promise<FileHandle> {
  const probe = await open(join(dataDir, 'probe'), 'w');
  await probe.close();
  return Object.getPrototypeOf(probe) as FileHandle;
}

describe('DevCredentialStore', () => {
  it('has nothing to load before the first QR login', async () => {
    await expect(store.load(SCOPE)).resolves.toBeNull();
  });

  it('saves and loads per account, in a 0700 directory and 0600 files', async () => {
    const other = { ...CREDS, imei: 'imei-b' };
    await store.save(SCOPE, CREDS);
    await store.save({ tenantId: T, channelAccountId: B }, other);
    await expect(store.load(SCOPE)).resolves.toEqual(CREDS);
    await expect(store.load({ tenantId: T, channelAccountId: B })).resolves.toEqual(other);
    expect(await mode(join(dataDir, 'sessions'))).toBe(0o700);
    expect(await mode(fileOf(A))).toBe(0o600);
    expect(await mode(fileOf(B))).toBe(0o600);
  });

  it('is 0600 from creation even under a permissive umask', async () => {
    const previous = process.umask(0);
    try {
      await store.save(SCOPE, CREDS);
    } finally {
      process.umask(previous);
    }
    expect(await mode(fileOf(A))).toBe(0o600);
    expect(await mode(join(dataDir, 'sessions'))).toBe(0o700);
  });

  it('replaces atomically and leaves no temp file behind', async () => {
    await store.save(SCOPE, CREDS);
    const before = (await stat(fileOf(A))).ino;
    await store.save(SCOPE, { ...CREDS, userAgent: 'agent-2' });
    expect((await stat(fileOf(A))).ino).not.toBe(before); // a new file renamed over the old one
    expect(await mode(fileOf(A))).toBe(0o600);
    expect((await store.load(SCOPE))?.userAgent).toBe('agent-2');
    expect(await readdir(join(dataDir, 'sessions'))).toEqual([`${A}.enc`]);
  });

  it('loads and saves with an account straight from the gateway config', async () => {
    const env = { NODE_ENV: 'development', ZALO_ACCOUNTS: JSON.stringify([SCOPE]) };
    const [account] = loadGatewayConfig(env).accounts;
    expect(account?.kind).toBe('zalo_personal');
    await expect(store.load(account!)).resolves.toBeNull();
    await store.save(account!, CREDS);
    await expect(store.load(account!)).resolves.toEqual(CREDS);
    await expect(store.load(SCOPE)).resolves.toEqual(CREDS); // the file holds the scope only
    const oa = { ...SCOPE, kind: 'zalo_oa' } as unknown as typeof SCOPE;
    expect((await rejection(store.load(oa))).code).toBe('CREDENTIALS_SCOPE_INVALID');
  });

  it('refuses a group/world-readable file without changing it, and reads a 0400 one', async () => {
    await store.save(SCOPE, CREDS);
    await chmod(fileOf(A), 0o644);
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_FILE_UNSAFE');
    expect(await mode(fileOf(A))).toBe(0o644); // load never chmods (root-owned or read-only mount)
    await chmod(fileOf(A), 0o400);
    await expect(store.load(SCOPE)).resolves.toEqual(CREDS);
    expect(await mode(fileOf(A))).toBe(0o400);
  });

  it('refuses a FIFO without blocking, and a file over 64 KiB without reading it all', async () => {
    await store.save(SCOPE, CREDS);
    await rm(fileOf(A));
    execFileSync('mkfifo', ['-m', '600', fileOf(A)]);
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_FILE_UNSAFE');
    await rm(fileOf(A));
    await writeFile(fileOf(A), ' '.repeat(64 * 1024 + 1), { mode: 0o600 });
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_FILE_UNSAFE');
    await rm(fileOf(A));
    await import('node:fs/promises').then(({ mkdir }) => mkdir(fileOf(A), { mode: 0o700 }));
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_FILE_UNSAFE');
  });

  it('fsyncs the sessions directory so the rename survives a crash', async () => {
    const proto = await fileHandleProto();
    const original = proto.sync;
    const synced: boolean[] = [];
    vi.spyOn(proto, 'sync').mockImplementation(function (this: FileHandle) {
      synced.push(fstatSync(this.fd).isDirectory());
      return original.call(this);
    });
    await store.save(SCOPE, CREDS);
    expect(synced).toContain(true);
  });

  it('reports a save as done when only the post-rename directory fsync fails', async () => {
    await store.save(SCOPE, CREDS);
    const proto = await fileHandleProto();
    const original = proto.sync;
    vi.spyOn(proto, 'sync').mockImplementation(function (this: FileHandle) {
      if (fstatSync(this.fd).isDirectory()) return Promise.reject(new Error('EIO'));
      return original.call(this);
    });
    await expect(store.save(SCOPE, { ...CREDS, userAgent: 'agent-2' })).resolves.toBeUndefined();
    vi.restoreAllMocks();
    expect((await store.load(SCOPE))?.userAgent).toBe('agent-2');
  });

  it('reads to the end when the filesystem returns short reads', async () => {
    await store.save(SCOPE, { ...CREDS, userAgent: 'u'.repeat(1000) });
    const proto = await fileHandleProto();
    const original = proto.read as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(proto, 'read').mockImplementation(function (this: FileHandle, ...args: unknown[]) {
      const [buffer, offset, length, position] = args as [Buffer, number, number, null];
      return original.call(this, buffer, offset, Math.min(length, 7), position) as never;
    });
    expect((await store.load(SCOPE))?.userAgent).toBe('u'.repeat(1000));
  });

  it('keeps an existing sessions directory as it is (owner and mode) and writes into it', async () => {
    await mkdir(join(dataDir, 'sessions'), { mode: 0o770 });
    await chmod(join(dataDir, 'sessions'), 0o770); // e.g. a pre-created root:node 0770 volume
    await store.save(SCOPE, CREDS);
    await store.save(SCOPE, CREDS);
    expect(await mode(join(dataDir, 'sessions'))).toBe(0o770);
    await expect(store.load(SCOPE)).resolves.toEqual(CREDS);
  });

  it('refuses a sessions path that is a file or a symlink, with a clear code', async () => {
    await writeFile(join(dataDir, 'sessions'), '');
    expect((await rejection(store.save(SCOPE, CREDS))).code).toBe('CREDENTIALS_DIR_UNUSABLE');
    await rm(join(dataDir, 'sessions'));
    await mkdir(join(dataDir, 'real'));
    await symlink(join(dataDir, 'real'), join(dataDir, 'sessions'));
    expect((await rejection(store.save(SCOPE, CREDS))).code).toBe('CREDENTIALS_DIR_UNUSABLE');
    expect(await readdir(join(dataDir, 'real'))).toEqual([]);
  });

  it('loads only from a real sessions directory, never through a symlink or a file', async () => {
    await mkdir(join(dataDir, 'real'));
    await new DevCredentialStore(join(dataDir, 'real'), keys).save(SCOPE, CREDS);
    await symlink(join(dataDir, 'real', 'sessions'), join(dataDir, 'sessions'));
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_DIR_UNUSABLE');
    await rm(join(dataDir, 'sessions'));
    await writeFile(join(dataDir, 'sessions'), '');
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_DIR_UNUSABLE');
  });

  it('refuses to save credentials that load() could not read back (over 64 KiB)', async () => {
    const big = { ...CREDS, cookie: [{ key: 'zpw_sek', value: 'x'.repeat(64 * 1024) }] };
    expect((await rejection(store.save(SCOPE, big))).code).toBe('CREDENTIALS_TOO_LARGE');
    await expect(store.load(SCOPE)).resolves.toBeNull();
    const fits = { ...CREDS, cookie: [{ key: 'zpw_sek', value: 'x'.repeat(60 * 1024) }] };
    await store.save(SCOPE, fits);
    await expect(store.load(SCOPE)).resolves.toEqual(fits);
  });

  it.skipIf(process.getuid?.() === 0)('refuses a sessions directory it cannot write', async () => {
    await mkdir(join(dataDir, 'sessions'), { mode: 0o500 });
    expect((await rejection(store.save(SCOPE, CREDS))).code).toBe('CREDENTIALS_DIR_UNUSABLE');
    await chmod(join(dataDir, 'sessions'), 0o700);
  });

  it('lowercases scope UUIDs: the same file, whatever case the caller used', async () => {
    const upper = { tenantId: T.toUpperCase(), channelAccountId: A.toUpperCase() };
    await store.save(upper, CREDS);
    expect(await readdir(join(dataDir, 'sessions'))).toEqual([`${A}.enc`]);
    await expect(store.load(SCOPE)).resolves.toEqual(CREDS);
    await expect(store.load(upper)).resolves.toEqual(CREDS);
    const plain = openCredentials(KEY, SCOPE, await readFile(fileOf(A)));
    expect(JSON.parse(String(plain))).toMatchObject(SCOPE);
  });

  it.each([
    ['a traversal id', { tenantId: T, channelAccountId: '../../etc/passwd' }],
    ['a nested path', { tenantId: T, channelAccountId: `${A}/x` }],
    ['an absolute path', { tenantId: T, channelAccountId: '/tmp/x' }],
    ['a missing tenant', { channelAccountId: A }],
  ])('refuses %s before touching the filesystem', async (_, scope) => {
    const s = scope as typeof SCOPE;
    expect((await rejection(store.save(s, CREDS))).code).toBe('CREDENTIALS_SCOPE_INVALID');
    expect((await rejection(store.load(s))).code).toBe('CREDENTIALS_SCOPE_INVALID');
    await expect(lstat(join(dataDir, 'sessions'))).rejects.toThrow();
  });

  it("refuses another tenant's file for the same account id", async () => {
    await store.save(SCOPE, CREDS);
    const err = await rejection(store.load({ tenantId: T2, channelAccountId: A }));
    expect(err.code).toBe('CREDENTIALS_DECRYPT_FAILED'); // the AAD binds the tenant
    // Sealed for T2 but claiming T inside: the scope inside is checked too.
    const other = { tenantId: T2, channelAccountId: A };
    await writeFile(
      fileOf(A),
      sealed(JSON.stringify({ version: 1, ...SCOPE, credentials: CREDS }), other),
    );
    expect((await rejection(store.load(other))).code).toBe('CREDENTIALS_SCOPE_MISMATCH');
  });

  it.each([
    ['malformed JSON', '{"credentials":{"imei":"IMEI-SENTINEL"'],
    [
      'an unknown shape',
      JSON.stringify({ version: 1, ...SCOPE, credentials: { cookie: 'zpw_sek' } }),
    ],
    ['raw credentials without scope', JSON.stringify(CREDS)],
  ])('rejects %s with a code only, never the contents', async (_, body) => {
    await store.save(SCOPE, CREDS);
    await writeFile(fileOf(A), sealed(body));
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_INVALID');
  });

  it('refuses to read through a symlink', async () => {
    const elsewhere = join(dataDir, 'elsewhere.json');
    await store.save(SCOPE, CREDS);
    await writeFile(elsewhere, await readFile(fileOf(A)));
    await rm(fileOf(A));
    await symlink(elsewhere, fileOf(A));
    const err = await rejection(store.load(SCOPE));
    expect(err.code).toBe('CREDENTIALS_FILE_UNSAFE'); // not a transient IO error to retry
    expect((err.cause as { code?: unknown }).code).toBe('ELOOP');
  });

  it('refuses invalid credentials without writing or echoing them', async () => {
    const bad = { ...CREDS, extra: 'COOKIE-SENTINEL' } as ZaloCredentials;
    expect((await rejection(store.save(SCOPE, bad))).code).toBe('CREDENTIALS_INVALID');
    await expect(store.load(SCOPE)).resolves.toBeNull();
  });

  it('cleans up the temp file when the rename fails', async () => {
    await store.save(SCOPE, CREDS);
    await rm(fileOf(A));
    await import('node:fs/promises').then(({ mkdir }) => mkdir(fileOf(A))); // rename onto a dir fails
    expect((await rejection(store.save(SCOPE, CREDS))).code).toBe('CREDENTIALS_IO');
    expect(await readdir(join(dataDir, 'sessions'))).toEqual([`${A}.enc`]);
  });
});

/** Every file under `dir`, recursively. */
async function allFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

describe('DevCredentialStore encryption', () => {
  it('writes no plaintext credential anywhere, and zeroes every key copy it used', async () => {
    await store.save(SCOPE, CREDS);
    await store.save(SCOPE, { ...CREDS, userAgent: 'agent-2' });
    await store.load(SCOPE);
    const files = await allFiles(dataDir);
    expect(files).toEqual([fileOf(A)]);
    const bytes = await readFile(fileOf(A));
    expect(bytes.subarray(0, 4).toString('latin1')).toBe('SPZC');
    for (const s of [...SECRETS, 'agent-2', T, A]) expect(bytes.includes(s)).toBe(false);
    expect(handed.length).toBe(3);
    for (const copy of handed) expect(copy.equals(Buffer.alloc(32))).toBe(true);
  });

  it('fails closed with a wrong key, without releasing anything', async () => {
    await store.save(SCOPE, CREDS);
    const wrong = new DevCredentialStore(dataDir, { configured: true, key: () => randomBytes(32) });
    expect((await rejection(wrong.load(SCOPE))).code).toBe('CREDENTIALS_DECRYPT_FAILED');
  });

  it.each([
    ['a flipped ciphertext byte', (b: Buffer) => (b[30]! ^= 1)],
    ['a flipped tag byte', (b: Buffer) => (b[b.length - 1]! ^= 1)],
    ['a flipped nonce byte', (b: Buffer) => (b[6]! ^= 1)],
    ['another format byte', (b: Buffer) => (b[4] = 2)],
  ])('refuses a tampered file: %s', async (_, tamper) => {
    await store.save(SCOPE, CREDS);
    const bytes = await readFile(fileOf(A));
    tamper(bytes);
    await writeFile(fileOf(A), bytes);
    expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_DECRYPT_FAILED');
  });

  it('refuses a truncated, empty or plaintext file', async () => {
    await store.save(SCOPE, CREDS);
    const bytes = await readFile(fileOf(A));
    for (const body of [
      bytes.subarray(0, 20),
      Buffer.alloc(0),
      Buffer.from(JSON.stringify(CREDS)),
    ]) {
      await writeFile(fileOf(A), body);
      expect((await rejection(store.load(SCOPE))).code).toBe('CREDENTIALS_DECRYPT_FAILED');
    }
  });

  it("refuses an account's file copied over another account's", async () => {
    await store.save(SCOPE, CREDS);
    await writeFile(fileOf(B), await readFile(fileOf(A)), { mode: 0o600 });
    const err = await rejection(store.load({ tenantId: T, channelAccountId: B }));
    expect(err.code).toBe('CREDENTIALS_DECRYPT_FAILED');
  });

  it('neither saves nor loads without a key, and says so by code only', async () => {
    const missing = new DevCredentialStore(dataDir, {
      configured: true,
      key: () => {
        throw new (class extends Error {})('/run/secrets/zalo_credentials_key');
      },
    });
    expect((await rejection(missing.save(SCOPE, CREDS))).code).toBe('CREDENTIALS_KEY_INVALID');
    expect(await allFiles(dataDir)).toEqual([]);
    const none = new DevCredentialStore(dataDir, fileKeyProvider(null));
    expect((await rejection(none.save(SCOPE, CREDS))).code).toBe('CREDENTIALS_KEY_MISSING');
    await expect(lstat(join(dataDir, 'sessions'))).rejects.toThrow(); // nothing touched
    await store.save(SCOPE, CREDS);
    // Not configured: nothing to load (QR login), as documented; the saved file is left alone.
    await expect(none.load(SCOPE)).resolves.toBeNull();
    expect(await allFiles(dataDir)).toEqual([fileOf(A)]);
    // Configured but unusable: the code, never null.
    const err = await rejection(missing.load(SCOPE));
    expect(err.code).toBe('CREDENTIALS_KEY_INVALID');
    expect(String(err)).not.toContain('/run/secrets');
    const absent = new DevCredentialStore(dataDir, fileKeyProvider(join(dataDir, 'no-such-key')));
    expect((await rejection(absent.load(SCOPE))).code).toBe('CREDENTIALS_KEY_MISSING');
  });

  const legacyOf = (id: string) => join(dataDir, 'sessions', `${id}.json`);
  const legacyBody = JSON.stringify({ version: 1, ...SCOPE, credentials: CREDS });

  it('deletes a legacy plaintext <id>.json on load, without reading it', async () => {
    await mkdir(join(dataDir, 'sessions'), { mode: 0o700 });
    await writeFile(legacyOf(A), legacyBody, { mode: 0o600 });
    await expect(store.load(SCOPE)).resolves.toBeNull(); // never used as credentials
    expect(await allFiles(dataDir)).toEqual([]);
    await store.save(SCOPE, CREDS);
    await writeFile(legacyOf(A), legacyBody, { mode: 0o600 });
    await expect(store.load(SCOPE)).resolves.toEqual(CREDS); // the sealed file only
    expect(await allFiles(dataDir)).toEqual([fileOf(A)]);
  });

  it('deletes a legacy plaintext <id>.json on load even with no key configured', async () => {
    const none = new DevCredentialStore(dataDir, fileKeyProvider(null));
    await expect(none.load(SCOPE)).resolves.toBeNull(); // no sessions/: nothing created
    await expect(lstat(join(dataDir, 'sessions'))).rejects.toThrow();
    await mkdir(join(dataDir, 'sessions'), { mode: 0o700 });
    await writeFile(legacyOf(A), legacyBody, { mode: 0o600 });
    await expect(none.load(SCOPE)).resolves.toBeNull();
    expect(await allFiles(dataDir)).toEqual([]);
    const target = join(dataDir, 'target');
    await writeFile(target, 'keep');
    await symlink(target, legacyOf(A));
    await expect(none.load(SCOPE)).resolves.toBeNull();
    await expect(lstat(legacyOf(A))).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('keep');
  });

  it('deletes a legacy plaintext <id>.json on save; no plaintext remains', async () => {
    await mkdir(join(dataDir, 'sessions'), { mode: 0o700 });
    await writeFile(legacyOf(A), legacyBody, { mode: 0o644 });
    await writeFile(legacyOf(B), legacyBody, { mode: 0o600 }); // another account: its own load/save
    await store.save(SCOPE, CREDS);
    expect((await allFiles(dataDir)).sort()).toEqual([fileOf(A), legacyOf(B)].sort());
    await store.save({ tenantId: T, channelAccountId: B }, CREDS);
    const files = await allFiles(dataDir);
    expect(files.sort()).toEqual([fileOf(A), fileOf(B)].sort());
    for (const f of files) {
      const bytes = await readFile(f);
      for (const s of SECRETS) expect(bytes.includes(s)).toBe(false);
    }
  });

  it('removes a legacy symlink itself, never its target', async () => {
    const target = join(dataDir, 'target');
    await writeFile(target, 'keep');
    await mkdir(join(dataDir, 'sessions'), { mode: 0o700 });
    await symlink(target, legacyOf(A));
    await store.save(SCOPE, CREDS);
    await expect(lstat(legacyOf(A))).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('keep');
  });
});

describe('session IPC', () => {
  const NOW = '2026-10-20T03:00:00.000Z';
  const status = {
    ...SCOPE,
    state: 'connected',
    selfUid: null,
    reason: null,
    closeCode: null,
    lastProbeAt: NOW,
    at: NOW,
  };
  const account = { ...SCOPE, kind: 'zalo_personal' };

  it('passes credentials to the child in the start message', () => {
    const start = { type: 'start', ...SCOPE, account, credentials: CREDS };
    expect(parseSupervisorMessage(start, SCOPE)).toEqual(start);
    const qr = { type: 'start', ...SCOPE, account, credentials: null };
    expect(parseSupervisorMessage(qr, SCOPE)).toEqual(qr);
  });

  it('accepts status, credentials and stop messages of the expected account', () => {
    expect(parseChildMessage({ type: 'status', ...SCOPE, status }, SCOPE).type).toBe('status');
    const saved = { type: 'credentials', ...SCOPE, credentials: CREDS };
    expect(parseChildMessage(saved, SCOPE)).toEqual(saved);
    expect(parseSupervisorMessage({ type: 'stop', ...SCOPE }, SCOPE).type).toBe('stop');
  });

  it('keeps a connected status without a probe answer (shared contract, owner 20/10)', () => {
    const unprobed = { type: 'status', ...SCOPE, status: { ...status, lastProbeAt: null } };
    expect(parseChildMessage(unprobed, SCOPE)).toMatchObject({ status: { lastProbeAt: null } });
  });

  it.each([
    ['credentials on a status message', { type: 'status', ...SCOPE, status, credentials: CREDS }],
    [
      'credentials with extra keys',
      { type: 'credentials', ...SCOPE, credentials: { ...CREDS, x: 1 } },
    ],
    ['an unknown type', { type: 'eval', ...SCOPE }],
    ['no scope', { type: 'status', status }],
    ['a string', 'COOKIE-SENTINEL'],
  ])('rejects %s from a child', (_, raw) => {
    expect(() => parseChildMessage(raw, SCOPE)).toThrow(new IpcError('IPC_INVALID'));
  });

  it.each(['taken_over', 'blocked'])(
    'never loses a %s alert over extra status keys: they are stripped, the state kept',
    (state) => {
      const event = {
        ...status,
        state,
        type: 'status',
        cookie: 'COOKIE-SENTINEL',
        extra: { x: 1 },
      };
      const msg = parseChildMessage({ type: 'status', ...SCOPE, status: event }, SCOPE);
      expect(msg).toEqual({ type: 'status', ...SCOPE, status: { ...status, state } });
      expect(JSON.stringify(msg)).not.toContain('COOKIE-SENTINEL');
    },
  );

  it.each([
    ['envelope', { type: 'status', ...SCOPE, tenantId: T2, status }],
    ['status', { type: 'status', ...SCOPE, status: { ...status, channelAccountId: B } }],
    ['credentials', { type: 'credentials', tenantId: T, channelAccountId: B, credentials: CREDS }],
  ])('rejects another account in the %s scope', (_, raw) => {
    expect(() => parseChildMessage(raw, SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
  });

  it('matches scopes whatever their UUID case, and passes them on lowercased', () => {
    const upper = { tenantId: T.toUpperCase(), channelAccountId: A.toUpperCase() };
    const saved = { type: 'credentials', ...upper, credentials: CREDS };
    expect(parseChildMessage(saved, SCOPE)).toEqual({ ...saved, ...SCOPE });
    const msg = parseChildMessage(
      { type: 'status', ...SCOPE, status: { ...status, ...upper } },
      upper,
    );
    expect(msg).toMatchObject({ ...SCOPE, status: SCOPE });
    const start = { type: 'start', ...SCOPE, account: { ...account, ...upper }, credentials: null };
    expect(parseSupervisorMessage(start, upper)).toEqual({ ...start, account });
  });

  it('rejects a start for a kind the gateway does not run', () => {
    const start = {
      type: 'start',
      ...SCOPE,
      account: { ...account, kind: 'zalo_oa' },
      credentials: null,
    };
    expect(() => parseSupervisorMessage(start, SCOPE)).toThrow(new IpcError('IPC_INVALID'));
  });

  it("rejects a start or send for another tenant's account", () => {
    const start = {
      type: 'start',
      ...SCOPE,
      account: { ...account, tenantId: T2 },
      credentials: null,
    };
    expect(() => parseSupervisorMessage(start, SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
    const command = {
      tenantId: T,
      channelAccountId: B,
      externalMessageId: '0199f000-0000-7000-8000-0000000000d4',
      origin: 'staff',
      priority: 'manual',
      threadType: 'user',
      threadId: '123',
      content: { type: 'text', text: 'Chào chị' },
      quoteMsgId: null,
    };
    expect(() => parseSupervisorMessage({ type: 'send', ...SCOPE, command }, SCOPE)).toThrow(
      new IpcError('IPC_SCOPE_MISMATCH'),
    );
    const own = { type: 'send', ...SCOPE, command: { ...command, channelAccountId: A } };
    expect(parseSupervisorMessage(own, SCOPE).type).toBe('send');
  });

  it('checks tenantId and channelAccountId at every depth, and lowercases them', () => {
    const deep = (tenantId: string, channelAccountId = A) => ({
      ...SCOPE,
      command: { ...SCOPE, media: [{ ref: { tenantId, channelAccountId, href: 'x' } }] },
    });
    expect(() => assertIpcScope(deep(T2), SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
    expect(() => assertIpcScope(deep(T, B), SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
    const lone = { ...SCOPE, items: [[{ tenantId: T2 }]] }; // one key alone is checked too
    expect(() => assertIpcScope(lone, SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
    expect(() => assertIpcScope({ ...SCOPE, x: { tenantId: 1 } }, SCOPE)).toThrow(IpcError);
    const ok = deep(T.toUpperCase(), A.toUpperCase());
    assertIpcScope(ok, SCOPE);
    expect(ok.command.media[0]?.ref).toMatchObject(SCOPE);
  });

  it('treats credentials as opaque zca data, not a scope', () => {
    const cookie = [{ key: 'tenantId', value: 'x', tenantId: 'not-a-scope' }];
    const saved = { type: 'credentials', ...SCOPE, credentials: { ...CREDS, cookie } };
    expect(parseChildMessage(saved, SCOPE)).toEqual(saved);
  });

  it('checks a nested `credentials` key: only the top-level start/credentials payload is opaque', () => {
    const nested = { ...SCOPE, command: { credentials: { tenantId: T2, channelAccountId: A } } };
    expect(() => assertIpcScope(nested, SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
    const statusLike = { type: 'status', ...SCOPE, credentials: { tenantId: T2 } };
    expect(() => assertIpcScope(statusLike, SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
    const deep = { type: 'credentials', ...SCOPE, x: [{ credentials: { channelAccountId: B } }] };
    expect(() => assertIpcScope(deep, SCOPE)).toThrow(new IpcError('IPC_SCOPE_MISMATCH'));
  });

  it('never echoes the rejected message', () => {
    try {
      parseChildMessage({ type: 'status', ...SCOPE, status, credentials: CREDS }, SCOPE);
    } catch (err) {
      const text = `${String(err)} ${JSON.stringify(err)}`;
      for (const s of SECRETS) expect(text).not.toContain(s);
      return;
    }
    throw new Error('expected an IpcError');
  });
});
