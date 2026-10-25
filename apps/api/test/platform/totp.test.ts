// Mandatory Super Admin TOTP (S1-15g): RFC 6238 vectors, the bounded clock window, malformed
// codes, the platform envelope (admin-bound AAD, tamper and substitution rejection, retained-key
// decryption, key buffers zeroed) and, against the Compose Postgres, that concurrent logins with
// one code consume its step once. Test-only key material, injected configuration.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  consumeTotpStep,
  findLoginAdmin,
  insertAdmin,
} from '../../src/modules/platform/auth/admins.repository.js';
import {
  ConfigPlatformKeyProvider,
  PlatformKeyProvider,
} from '../../src/modules/platform/auth/platform-key-provider.js';
import {
  base32,
  hotp,
  TOTP_SECRET_BYTES,
  TotpService,
  totpStep,
} from '../../src/modules/platform/auth/totp.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';

const dir = mkdtempSync(join(tmpdir(), 'spamkt-totp-'));
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await closeDatabase();
});
let files = 0;
const file = (content: string) => {
  const path = join(dir, `f${files++}`);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};
const key = (offset: number) =>
  Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + offset) % 256)).toString('base64');
const providerOf = (version: number, keyring: Record<number, string> = {}, current = key(17)) =>
  new ConfigPlatformKeyProvider(
    loadApiConfig(
      {
        NODE_ENV: 'test',
        DB_PASSWORD: 'x',
        PLATFORM_TOTP_KEY_FILE: file(current),
        PLATFORM_TOTP_KEY_VERSION: String(version),
        ...(Object.keys(keyring).length > 0 && {
          PLATFORM_TOTP_KEYRING_FILE: file(JSON.stringify(keyring)),
        }),
      },
      { scrubSecrets: false },
    ),
  );

// RFC 6238 Appendix B, SHA1 seed: the last 6 of its 8-digit values.
const RFC_SECRET = Buffer.from('12345678901234567890');
const RFC_VECTORS: [number, string][] = [
  [59, '287082'],
  [1111111109, '081804'],
  [1111111111, '050471'],
  [1234567890, '005924'],
  [2000000000, '279037'],
  [20000000000, '353130'],
];
const at = (seconds: number) => seconds * 1000;

describe('RFC 6238 / 4226', () => {
  it.each(RFC_VECTORS)('T=%i gives %s', (seconds, code) => {
    expect(hotp(RFC_SECRET, totpStep(at(seconds)))).toBe(code);
  });

  it('encodes the otpauth secret in RFC 4648 base32', () => {
    expect(base32(RFC_SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32(Buffer.from('f'))).toBe('MY');
    const service = new TotpService(providerOf(1));
    const uri = service.enrollmentUri(RFC_SECRET, 'root@example.vn');
    expect(uri).toBe(
      'otpauth://totp/spamkt%3Aroot%40example.vn?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=spamkt&algorithm=SHA1&digits=6&period=30',
    );
    const secret = service.generateSecret();
    expect(secret).toHaveLength(TOTP_SECRET_BYTES);
    expect(secret.equals(service.generateSecret())).toBe(false);
  });
});

describe('TotpService.verify', () => {
  const service = new TotpService(providerOf(1));
  const now = at(1111111111);
  const step = totpStep(now);

  it('accepts the current step and one either side, returning the matched step', () => {
    for (const offset of [-1, 0, 1]) {
      expect(service.verify(RFC_SECRET, hotp(RFC_SECRET, step + offset), now)).toBe(step + offset);
    }
  });

  it('refuses codes two steps away, other secrets and malformed codes', () => {
    for (const offset of [-2, 2, 10]) {
      expect(service.verify(RFC_SECRET, hotp(RFC_SECRET, step + offset), now)).toBeUndefined();
    }
    expect(service.verify(Buffer.alloc(20, 7), hotp(RFC_SECRET, step), now)).toBeUndefined();
    const code = hotp(RFC_SECRET, step);
    for (const bad of [
      '',
      code.slice(1),
      `${code}0`,
      ` ${code}`,
      `${code}\n`,
      '12345a',
      '１２３４５６',
    ]) {
      expect(service.verify(RFC_SECRET, bad, now)).toBeUndefined();
    }
    expect(service.verify(RFC_SECRET, Number(code) as unknown as string, now)).toBeUndefined();
  });

  it('compares every window step, whatever matches first', () => {
    const hmacs = vi.spyOn(Buffer, 'from');
    try {
      service.verify(RFC_SECRET, hotp(RFC_SECRET, step - 1), now);
      const codes = hmacs.mock.calls.filter(([v]) => typeof v === 'string' && /^\d{6}$/.test(v));
      expect(codes).toHaveLength(4); // the given code and all three candidates
    } finally {
      hmacs.mockRestore();
    }
  });
});

describe('TotpService secret envelope', () => {
  const admin = uuidv7();

  it('round-trips under the current version, bound to the admin', async () => {
    const service = new TotpService(providerOf(2, { 1: key(23) }));
    const envelope = await service.encryptSecret(admin, RFC_SECRET);
    expect(envelope.readUInt32BE(0)).toBe(2);
    expect(envelope.length).toBe(4 + 12 + 20 + 16);
    expect(envelope.includes(RFC_SECRET)).toBe(false);
    expect((await service.decryptSecret(admin, envelope)).equals(RFC_SECRET)).toBe(true);
    expect((await service.decryptSecret(admin.toUpperCase(), envelope)).equals(RFC_SECRET)).toBe(
      true,
    );
    const again = await service.encryptSecret(admin, RFC_SECRET);
    expect(again.equals(envelope)).toBe(false); // a fresh nonce each time
  });

  it('refuses another admin, any changed byte and a changed version header', async () => {
    const service = new TotpService(providerOf(2, { 1: key(23) }));
    const envelope = await service.encryptSecret(admin, RFC_SECRET);
    const code = async (run: () => Promise<unknown>) =>
      ((await failureOf(run)) as { code?: string }).code;
    expect(await code(() => service.decryptSecret(uuidv7(), envelope))).toBe('CRYPTO_AUTH_FAILED');
    for (const index of [4, 16, 20, envelope.length - 1]) {
      const tampered = Buffer.from(envelope);
      tampered[index]! ^= 1;
      expect(await code(() => service.decryptSecret(admin, tampered))).toBe('CRYPTO_AUTH_FAILED');
    }
    const relabelled = Buffer.from(envelope);
    relabelled.writeUInt32BE(1, 0); // a retained version: another key and AAD
    expect(await code(() => service.decryptSecret(admin, relabelled))).toBe('CRYPTO_AUTH_FAILED');
    const unknown = Buffer.from(envelope);
    unknown.writeUInt32BE(9, 0);
    expect(await code(() => service.decryptSecret(admin, unknown))).toBe(
      'CRYPTO_MASTER_KEY_UNKNOWN',
    );
    expect(await code(() => service.decryptSecret(admin, envelope.subarray(0, 32)))).toBe(
      'CRYPTO_ENVELOPE_MALFORMED',
    );
    expect(await code(() => service.encryptSecret('root', RFC_SECRET))).toBe(
      'CRYPTO_INPUT_INVALID',
    );
  });

  it('opens an envelope of a retained key after the key changed; seals with the new one', async () => {
    const before = new TotpService(providerOf(1, {}, key(23)));
    const old = await before.encryptSecret(admin, RFC_SECRET);
    const after = new TotpService(providerOf(2, { 1: key(23) }));
    expect((await after.decryptSecret(admin, old)).equals(RFC_SECRET)).toBe(true);
    expect((await after.encryptSecret(admin, RFC_SECRET)).readUInt32BE(0)).toBe(2);
    const forgotten = new TotpService(providerOf(2));
    const error = await failureOf(() => forgotten.decryptSecret(admin, old));
    expect(error).toMatchObject({ code: 'CRYPTO_MASTER_KEY_UNKNOWN' });
  });

  it('zeroes every key copy and the decrypted secret of verifyEncrypted', async () => {
    const real = providerOf(1);
    const handed: Buffer[] = [];
    const tracking = new (class extends PlatformKeyProvider {
      currentVersion = () => real.currentVersion();
      fingerprint = (v: number) => real.fingerprint(v);
      key = async (v: number) => {
        const k = await real.key(v);
        handed.push(k);
        return k;
      };
    })();
    const service = new TotpService(tracking);
    const envelope = await service.encryptSecret(admin, RFC_SECRET);
    const decrypted: Buffer[] = [];
    const decrypt = service.decryptSecret.bind(service);
    vi.spyOn(service, 'decryptSecret').mockImplementation(async (...args) => {
      const secret = await decrypt(...args);
      decrypted.push(secret);
      return secret;
    });
    const now = Date.now();
    const step = await service.verifyEncrypted(
      admin,
      envelope,
      hotp(RFC_SECRET, totpStep(now)),
      now,
    );
    expect(step).toBe(totpStep(now));
    expect(handed).toHaveLength(2);
    for (const buffer of [...handed, ...decrypted]) expect(buffer.every((b) => b === 0)).toBe(true);
  });
});

describe('one code, one login (with consumeTotpStep)', () => {
  it('accepts a code once, also when it is replayed concurrently', async () => {
    const service = new TotpService(providerOf(1));
    const adminId = uuidv7();
    const email = `totp-${adminId}@example.vn`;
    const now = Date.now();
    const secret = service.generateSecret();
    const code = hotp(secret, totpStep(now));
    // Enrolment (S1-15h): the id is chosen first, the envelope is bound to it, an older step was
    // consumed by the confirmation; the login code is the current one.
    const totpSecretEnc = await service.encryptSecret(adminId, secret);
    secret.fill(0);
    await withPlatform((tx) =>
      insertAdmin(tx, {
        id: adminId,
        email,
        fullName: 'Quản trị',
        passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA',
        totpSecretEnc,
        confirmedStep: totpStep(now) - 5,
      }),
    );
    const login = () =>
      withPlatform(async (tx) => {
        const stored = await findLoginAdmin(tx, email);
        const step = await service.verifyEncrypted(adminId, stored!.totpSecretEnc, code, now);
        return step !== undefined && (await consumeTotpStep(tx, adminId, step));
      });
    const results = await Promise.all(Array.from({ length: 6 }, login));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await login()).toBe(false);
  });
});
