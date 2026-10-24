// Password and token primitives (S1-07b): argon2id parameters and dummy verification, strict HS256
// access tokens, refresh-token entropy and digests. Equal work per attempt is checked here by
// counting argon2 calls; wall-clock timing is the opt-in benchmark password-timing.serial.test.ts.
import { createHash, createSecretKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { SignJWT, type JWTPayload } from 'jose';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';
import { describe, expect, it, vi } from 'vitest';
import * as argon2 from 'argon2';

// Counts argon2 verifications (the real function runs): one per credential attempt. `failHashes`
// makes the next N argon2.hash calls reject (an injected failure of the dummy hash).
const { verifyCalls, failures } = vi.hoisted(() => ({
  verifyCalls: [] as string[],
  failures: { hashes: 0 },
}));
vi.mock('argon2', async (importOriginal) => {
  const real = await importOriginal<typeof import('argon2')>();
  return {
    ...real,
    hash: (password: string, options: Parameters<typeof real.hash>[1]) => {
      if (failures.hashes > 0) {
        failures.hashes--;
        return Promise.reject(new Error('injected argon2 failure'));
      }
      return real.hash(password, options);
    },
    verify: (digest: string, password: string | Buffer) => {
      verifyCalls.push(digest);
      return real.verify(digest, password);
    },
  };
});
import { ACCESS_TOKEN_TTL_SECONDS, type ApiAuthConfig } from '../../src/platform/config/auth.js';
import type { ApiConfig } from '../../src/platform/config/config.module.js';
import {
  ARGON2_PARAMS,
  MAX_PASSWORD_BYTES,
  PasswordInputError,
  PasswordService,
} from '../../src/modules/auth/password.service.js';
import {
  AccessTokenError,
  constantTimeEqual,
  generateRefreshToken,
  refreshTokenDigest,
  signAccessToken,
  TokenService,
  verifyAccessToken,
} from '../../src/modules/auth/token.service.js';

const auth = {
  jwtSecret: createSecretKey(randomBytes(32)),
  accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
};
const subject = { tid: uuidv7(), sub: uuidv7(), sid: uuidv4() };
const NOW = Date.UTC(2026, 9, 24, 3, 0, 0);
const iat = NOW / 1000;

/** A token over arbitrary header/claims with `key` (default: the real secret). */
const forge = (
  claims: JWTPayload,
  header: { alg: string; typ?: string } = { alg: 'HS256', typ: 'JWT' },
  key: Parameters<SignJWT['sign']>[0] = auth.jwtSecret,
) => new SignJWT(claims).setProtectedHeader(header).sign(key);
const valid = { aud: 'tenant', ...subject, iat, exp: iat + ACCESS_TOKEN_TTL_SECONDS };
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

async function rejection(token: unknown, now = NOW): Promise<AccessTokenError> {
  const error = await verifyAccessToken(auth, token, now).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AccessTokenError);
  return error as AccessTokenError;
}

describe('PasswordService', () => {
  const passwords = new PasswordService();

  it('hashes with the fixed argon2id parameters, a fresh salt each time', async () => {
    expect(ARGON2_PARAMS).toEqual({
      ...{ type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 },
      hashLength: 32,
    });
    const [a, b] = await Promise.all([
      passwords.hash('correct horse'),
      passwords.hash('correct horse'),
    ]);
    for (const hash of [a, b]) {
      expect(hash).toMatch(/^\$argon2id\$v=19\$/);
      for (const param of ['m=19456', 't=2', 'p=1']) expect(hash).toContain(param);
      expect(passwords.needsRehash(hash)).toBe(false);
    }
    expect(a).not.toBe(b);
    expect(passwords.needsRehash('$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2g')).toBe(
      true,
    );
    expect(passwords.needsRehash('not a hash')).toBe(true);
  });

  it('verifies the exact password only: no trimming, case folding or Unicode normalisation', async () => {
    const password = ' Mật khẩú ';
    const hash = await passwords.hash(password);
    expect(await passwords.verify(hash, password)).toBe(true);
    for (const other of [password.trim(), password.toUpperCase(), password.normalize('NFC'), ''])
      expect(await passwords.verify(hash, other)).toBe(false);
  });

  it('accepts long passphrases and refuses empty or oversized input without echoing it', async () => {
    const long = 'đ'.repeat(MAX_PASSWORD_BYTES / 2); // 2 UTF-8 bytes each: exactly the limit
    expect(await passwords.verify(await passwords.hash(long), long)).toBe(true);
    const over = `${long}x`;
    await expect(passwords.hash(over)).rejects.toThrow(PasswordInputError);
    await expect(passwords.hash('')).rejects.toThrow(PasswordInputError);
    const error = await passwords.hash(over).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain('đđ');
    expect(await passwords.verify(await passwords.hash(long), over)).toBe(false);
  });

  it('runs exactly one argon2 verification per attempt, the dummy one when there is no usable hash', async () => {
    const service = new PasswordService();
    await service.onModuleInit(); // precomputes the dummy hash
    const real = await service.hash('s3cret-pass');
    const cases: [string | undefined, string][] = [
      [real, 's3cret-pass'],
      [real, 'wrong'],
      [undefined, 's3cret-pass'], // unknown / invited / disabled / locked
      ['$2b$10$bcrypt-looking', 's3cret-pass'], // not argon2id: never trusted
    ];
    const results = [];
    const targets = [];
    for (const [hash, password] of cases) {
      verifyCalls.length = 0;
      results.push(await service.verify(hash, password));
      expect(verifyCalls).toHaveLength(1);
      targets.push(verifyCalls[0]!);
    }
    expect(results).toEqual([true, false, false, false]);
    // Both refusals without a usable hash verified the same dummy, an argon2id hash made with the
    // parameters of real ones.
    const [, , dummy, dummy2] = targets;
    expect(dummy).toBe(dummy2);
    expect(dummy).not.toBe(real);
    expect(dummy).toMatch(/^\$argon2id\$v=19\$/);
    expect(service.needsRehash(dummy!)).toBe(false);
  });

  it('a malformed argon2id hash is a false after the dummy work, never a throw', async () => {
    verifyCalls.length = 0;
    expect(await passwords.verify('$argon2id$v=19$garbage', 'pw')).toBe(false);
    // The malformed hash fails parsing (no work), then the dummy is verified.
    expect(verifyCalls.slice(1)).toEqual([expect.stringMatching(/^\$argon2id\$v=19\$m=19456/)]);
    expect(await passwords.verify(undefined, 42 as unknown as string)).toBe(false);
  });

  it('a failed dummy hash is not cached: verify returns false, the next call rebuilds it', async () => {
    const service = new PasswordService();
    failures.hashes = 1;
    await expect(service.onModuleInit()).rejects.toThrow('injected'); // startup fails loudly
    failures.hashes = 2; // also fails the dummy of the next two attempts
    await expect(service.verify(undefined, 'pw')).resolves.toBe(false);
    await expect(service.verify('$argon2id$v=19$garbage', 'pw')).resolves.toBe(false);
    expect(failures.hashes).toBe(0);
    verifyCalls.length = 0;
    await expect(service.verify(undefined, 'pw')).resolves.toBe(false);
    expect(verifyCalls).toHaveLength(1); // a fresh dummy hash, verified once
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });

  it('refuses lone UTF-16 surrogates: never hashed, never verified against the real hash', async () => {
    const real = await passwords.hash('pass\u{1F600}word');
    for (const broken of ['pass\uD83Dword', 'pass\uDE00word', '\uD83D']) {
      await expect(passwords.hash(broken)).rejects.toThrow(PasswordInputError);
      verifyCalls.length = 0;
      expect(await passwords.verify(real, broken)).toBe(false);
      expect(verifyCalls).toHaveLength(1);
      expect(verifyCalls[0]).not.toBe(real); // the dummy, not the stored hash
    }
    expect(await passwords.verify(real, 'pass\u{1F600}word')).toBe(true);
  });
});

describe('access tokens', () => {
  it('signs HS256 JWTs with aud=tenant, tid/sub/sid and a 15-minute lifetime', async () => {
    const token = await signAccessToken(auth, subject, NOW);
    const [header, payload] = token
      .split('.', 2)
      .map((part) => JSON.parse(Buffer.from(part!, 'base64url').toString()) as unknown);
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(payload).toEqual(valid);
    expect(await verifyAccessToken(auth, token, NOW)).toEqual({ ...subject, iat, exp: valid.exp });
    // 5 s clock tolerance: still valid one second before exp + 5 s, expired at it.
    await expect(verifyAccessToken(auth, token, NOW + 904_000)).resolves.toBeDefined();
    expect((await rejection(token, NOW + 905_000)).reason).toBe('expired');
  });

  it('tolerates 5 s of clock skew on iat, not more', async () => {
    const ahead = (s: number) => ({
      ...valid,
      iat: iat + s,
      exp: iat + s + ACCESS_TOKEN_TTL_SECONDS,
    });
    await expect(verifyAccessToken(auth, await forge(ahead(5)), NOW)).resolves.toMatchObject(
      subject,
    );
    expect((await rejection(await forge(ahead(6)))).reason).toBe('invalid');
  });

  it('refuses to sign a subject that is not lower-case UUIDs', async () => {
    for (const bad of [
      { ...subject, tid: 'demo' },
      { ...subject, sid: subject.sid.toUpperCase() },
    ])
      await expect(signAccessToken(auth, bad, NOW)).rejects.toThrow(TypeError);
  });

  it('rejects alg none, other algorithms and other keys', async () => {
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(valid)}.`;
    expect((await rejection(none)).reason).toBe('invalid');
    const secret = auth.jwtSecret;
    expect((await rejection(await forge(valid, { alg: 'HS512', typ: 'JWT' }, secret))).reason).toBe(
      'invalid',
    );
    const other = createSecretKey(randomBytes(32));
    await rejection(await forge(valid, undefined, other));
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await rejection(await forge(valid, { alg: 'RS256', typ: 'JWT' }, privateKey));
  });

  it('rejects a tampered payload or signature', async () => {
    const token = await signAccessToken(auth, subject, NOW);
    const [h, , s] = token.split('.');
    await rejection(`${h}.${b64({ ...valid, tid: uuidv7() })}.${s}`);
    const flipped = `${s!.slice(0, -2)}${s!.at(-2) === 'A' ? 'B' : 'A'}${s!.at(-1)}`;
    await rejection(`${h}.${token.split('.')[1]}.${flipped}`);
    await rejection(`${token}x`);
    for (const junk of ['', 'a.b.c', 42, null, 'x'.repeat(2000)]) await rejection(junk);
  });

  it('rejects a wrong audience, wrong typ, missing, malformed or extra claims', async () => {
    const noAud: JWTPayload = { ...valid, aud: undefined };
    const bad: JWTPayload[] = [
      { ...valid, aud: 'platform' },
      { ...valid, aud: ['tenant', 'platform'] },
      noAud,
      { ...valid, sid: undefined },
      { ...valid, tid: 'not-a-uuid' },
      { ...valid, sub: subject.sub.toUpperCase() },
      { ...valid, sub: 7 as unknown as string },
      { ...valid, role: 'owner' },
      { ...valid, exp: iat + 3600 }, // longer than 15 minutes
      { ...valid, iat: iat + 60, exp: iat + 60 + ACCESS_TOKEN_TTL_SECONDS }, // issued in the future
      { ...valid, iat: iat + 0.5 },
    ];
    for (const claims of bad) expect((await rejection(await forge(claims))).reason).toBe('invalid');
    await rejection(await forge(valid, { alg: 'HS256' })); // no typ
    await rejection(await forge(valid, { alg: 'HS256', typ: 'at+jwt' }));
  });

  it('TokenService binds the configured secret and needs the api auth settings', async () => {
    const service = new TokenService({ auth: auth as ApiAuthConfig } as ApiConfig);
    const token = await service.signAccessToken(subject);
    await expect(service.verifyAccessToken(token)).resolves.toMatchObject(subject);
    expect(() => new TokenService({} as ApiConfig)).toThrow('auth settings are required');
    expect(inspect(service, { showHidden: true })).not.toContain(
      auth.jwtSecret.export().toString('base64'),
    );
  });

  it('errors never quote the token', async () => {
    const token = await signAccessToken(auth, subject, NOW);
    const error = await rejection(token, NOW + 3_600_000);
    expect(`${error.message} ${inspect(error)}`).not.toContain(token.split('.')[1]!);
  });
});

describe('refresh tokens', () => {
  it('are 32 random bytes as unpadded base64url, stored only as their SHA-256 digest', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const { token, digest } = generateRefreshToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
      expect(digest).toEqual(createHash('sha256').update(token).digest());
      expect(digest).toHaveLength(32);
      expect(refreshTokenDigest(token)).toEqual(digest);
      seen.add(token);
    }
    expect(seen.size).toBe(200);
  });

  it('digest only the canonical form: anything else is never looked up', () => {
    const { token } = generateRefreshToken();
    const last = token.at(-1)!;
    // Same 32 bytes, other (unused) low bits in the last character: not canonical.
    expect('AEIMQUYcgkosw048').toContain(last); // the 2 unused low bits are zero
    const alias = `${token.slice(0, -1)}${String.fromCharCode(last.charCodeAt(0) + 1)}`;
    expect(Buffer.from(alias, 'base64url')).toEqual(Buffer.from(token, 'base64url'));
    const bad: unknown[] = [alias, `${token}=`, token.slice(1), `${token}A`, '', 1];
    bad.push(token.replace(/./, '+'));
    for (const value of bad) expect(refreshTokenDigest(value)).toBeUndefined();
  });

  it('constantTimeEqual compares contents and treats a length mismatch as unequal', () => {
    const a = randomBytes(32);
    expect(constantTimeEqual(a, Buffer.from(a))).toBe(true);
    expect(constantTimeEqual(a, randomBytes(32))).toBe(false);
    expect(constantTimeEqual(a, a.subarray(0, 31))).toBe(false);
    expect(constantTimeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });
});
