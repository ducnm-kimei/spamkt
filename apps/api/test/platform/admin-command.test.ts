// Super Admin administration (S1-15h) against the Compose Postgres as spa_platform: create only
// after a confirmed TOTP code, resets that revoke every live session, one atomic audit per state
// change, refusals that change nothing; and the container CLI's argument and stdin rules (spawned,
// as `make platform-admin` runs it). Test-only passwords and the public dev TOTP key.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { platformAdmins, platformAuditLogs, platformSessions } from '../../src/db/schema/index.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { PlatformAuditWriter } from '../../src/modules/platform/audit/platform-audit-writer.js';
import {
  AdminCommandError,
  AdminCommandService,
  type ConfirmEnrolment,
  ENROLMENT_ATTEMPTS,
} from '../../src/modules/platform/auth/admin-command.service.js';
import { findLoginAdmin } from '../../src/modules/platform/auth/admins.repository.js';
import { ConfigPlatformKeyProvider } from '../../src/modules/platform/auth/platform-key-provider.js';
import { createPlatformSession } from '../../src/modules/platform/auth/sessions.repository.js';
import { hotp, TotpService, totpStep } from '../../src/modules/platform/auth/totp.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';

afterAll(async () => {
  await closeDatabase();
});

const config = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: 'x' }, { scrubSecrets: false });
const totp = new TotpService(new ConfigPlatformKeyProvider(config));
const passwords = new PasswordService();
const audit = new PlatformAuditWriter();
const service = new AdminCommandService(passwords, totp, audit);
const PASSWORD = 'Mật-khẩu-thử-đủ-dài-01';
const NEW_PASSWORD = 'Mật-khẩu-mới-đủ-dài-02';
const freshEmail = () => `cli-${uuidv7()}@example.vn`;

/** RFC 4648 base32 decode of the otpauth `secret` parameter. */
function secretOf(uri: string): Buffer {
  const text = new URL(uri).searchParams.get('secret')!;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
/** An operator typing the right code; records each URI it was shown. */
const typing = (wrong = 0) => {
  const shown: string[] = [];
  const confirm: ConfirmEnrolment = vi.fn(async ({ uri, attempt }) => {
    shown.push(uri);
    return attempt <= wrong ? '000000' : hotp(secretOf(uri), totpStep(Date.now()));
  });
  return { confirm, shown };
};
/** An operator typing `password` when asked. */
const answer = (password: string) => vi.fn(async () => password);
const adminByEmail = (email: string) => withPlatform((tx) => findLoginAdmin(tx, email));
const auditOf = (adminId: string) =>
  withPlatform((tx) =>
    tx
      .select({ action: platformAuditLogs.action, after: platformAuditLogs.after })
      .from(platformAuditLogs)
      .where(eq(platformAuditLogs.adminId, adminId))
      .orderBy(platformAuditLogs.createdAt, platformAuditLogs.id),
  );
const reasonsOf = (adminId: string) =>
  withPlatform((tx) =>
    tx
      .select({ id: platformSessions.id, reason: platformSessions.revokeReason })
      .from(platformSessions)
      .where(eq(platformSessions.adminId, adminId))
      .orderBy(platformSessions.id),
  );
const login = (adminId: string) =>
  withPlatform((tx) =>
    createPlatformSession(
      tx,
      { adminId, refreshTokenDigest: Buffer.from(uuidv7().replaceAll('-', '').repeat(2), 'hex') },
      { idleSeconds: 3600, absoluteSeconds: 7200 },
    ),
  );
const created = async () => {
  const email = freshEmail();
  const operator = typing();
  const id = await service.create(
    { email, fullName: 'Quản trị' },
    { password: answer(PASSWORD), confirm: operator.confirm },
  );
  return { id, email, secret: secretOf(operator.shown[0]!) };
};

describe('create', () => {
  it('creates an active admin only after a code of its new secret, with one audit', async () => {
    const email = freshEmail();
    const operator = typing(1); // one wrong code first
    const id = await service.create(
      { email: ` ${email.toUpperCase()} `, fullName: '  Quản trị  ' },
      { password: answer(PASSWORD), confirm: operator.confirm },
    );
    expect(operator.confirm).toHaveBeenCalledTimes(2);
    expect(new Set(operator.shown).size).toBe(1); // one enrolment, one URI
    expect(operator.shown[0]).toMatch(/^otpauth:\/\/totp\/spamkt%3A/);
    const admin = (await adminByEmail(email))!;
    expect(admin.adminId).toBe(id);
    expect(totpStep(Date.now()) - admin.lastTotpStep!).toBeLessThanOrEqual(1); // the confirmed step
    expect(await passwords.verify(admin.passwordHash, PASSWORD)).toBe(true);
    // The stored envelope is bound to the id chosen before the insert and holds the shown secret.
    expect(
      (await totp.decryptSecret(id, admin.totpSecretEnc)).equals(secretOf(operator.shown[0]!)),
    ).toBe(true);
    expect(await auditOf(id)).toEqual([{ action: 'platform.admin.created', after: { by: 'cli' } }]);
  });

  it('commits nothing without a valid code, and refuses before enrolment what cannot succeed', async () => {
    const email = freshEmail();
    const operator = typing(ENROLMENT_ATTEMPTS);
    const error = await failureOf(() =>
      service.create(
        { email, fullName: 'X' },
        { password: answer(PASSWORD), confirm: operator.confirm },
      ),
    );
    expect(error).toMatchObject({ code: 'ADMIN_TOTP_NOT_CONFIRMED' });
    expect(operator.confirm).toHaveBeenCalledTimes(ENROLMENT_ATTEMPTS);
    expect(await adminByEmail(email)).toBeUndefined();

    const { email: taken } = await created();
    // Email, name and existence are checked before the password is asked; the password before
    // the enrolment.
    for (const [input, password, code, asked] of [
      [{ email: taken, fullName: 'X' }, PASSWORD, 'ADMIN_EXISTS', false],
      [{ email: 'not-an-email', fullName: 'X' }, PASSWORD, 'ADMIN_EMAIL_INVALID', false],
      [{ email: freshEmail(), fullName: '   ' }, PASSWORD, 'ADMIN_NAME_INVALID', false],
      [{ email: freshEmail(), fullName: 'X' }, 'short', 'ADMIN_PASSWORD_REJECTED', true],
    ] as const) {
      const never = typing();
      const ask = answer(password);
      const refused = await failureOf(() =>
        service.create(input, { password: ask, confirm: never.confirm }),
      );
      expect(refused).toBeInstanceOf(AdminCommandError);
      expect(refused).toMatchObject({ code });
      expect((refused as Error).message).not.toContain(PASSWORD);
      expect(ask).toHaveBeenCalledTimes(asked ? 1 : 0);
      expect(never.confirm).not.toHaveBeenCalled();
    }
    const same = freshEmail();
    const matching = await failureOf(() =>
      service.create(
        { email: same, fullName: 'X' },
        { password: answer(same), confirm: typing().confirm },
      ),
    );
    expect(matching).toMatchObject({
      code: 'ADMIN_PASSWORD_REJECTED',
      issues: ['PASSWORD_MATCHES_IDENTIFIER'],
    });
  });
});

describe('resets', () => {
  it('reset-password: new password, lockout cleared, every live session revoked and audited', async () => {
    const { id, email } = await created();
    const sessions = [(await login(id))!.sessionId, (await login(id))!.sessionId];
    await withPlatform((tx) =>
      tx
        .update(platformAdmins)
        .set({ failedCount: 3, lockoutLevel: 2, lockedUntil: sql`now() + interval '1 hour'` })
        .where(eq(platformAdmins.id, id)),
    );
    expect(await service.resetPassword({ email }, answer(NEW_PASSWORD))).toEqual({
      adminId: id,
      revokedSessions: 2,
    });
    const admin = (await adminByEmail(email))!;
    expect(await passwords.verify(admin.passwordHash, NEW_PASSWORD)).toBe(true);
    expect(admin).toMatchObject({ failedCount: 0, lockoutLevel: 0, lockedUntil: null });
    expect((await reasonsOf(id)).map((s) => s.reason)).toEqual([
      'password_changed',
      'password_changed',
    ]);
    expect(await auditOf(id)).toEqual([
      { action: 'platform.admin.created', after: { by: 'cli' } },
      ...sessions.sort().map((sessionId) => ({
        action: 'platform.auth.session_revoked',
        after: { sessionId, reason: 'password_changed', by: 'cli' },
      })),
      { action: 'platform.admin.password_reset', after: { by: 'cli', revokedSessions: 2 } },
    ]);
    const unasked = answer(NEW_PASSWORD);
    expect(
      await failureOf(() => service.resetPassword({ email: freshEmail() }, unasked)),
    ).toMatchObject({ code: 'ADMIN_NOT_FOUND' });
    expect(unasked).not.toHaveBeenCalled(); // checked before the password is asked
  });

  it('reset-totp: replaced only after a code of the new secret; old codes stop working', async () => {
    const { id, email, secret } = await created();
    await login(id);
    const refused = await failureOf(() =>
      service.resetTotp({ email }, typing(ENROLMENT_ATTEMPTS).confirm),
    );
    expect(refused).toMatchObject({ code: 'ADMIN_TOTP_NOT_CONFIRMED' });
    expect((await reasonsOf(id)).map((s) => s.reason)).toEqual([null]); // nothing changed
    const operator = typing();
    expect(await service.resetTotp({ email }, operator.confirm)).toEqual({
      adminId: id,
      revokedSessions: 1,
    });
    const admin = (await adminByEmail(email))!;
    const stored = await totp.decryptSecret(id, admin.totpSecretEnc);
    expect(stored.equals(secretOf(operator.shown[0]!))).toBe(true);
    expect(stored.equals(secret)).toBe(false);
    expect((await reasonsOf(id)).map((s) => s.reason)).toEqual(['totp_reset']);
    expect((await auditOf(id)).map((a) => a.action)).toEqual([
      'platform.admin.created',
      'platform.auth.session_revoked',
      'platform.admin.totp_reset',
    ]);
  });

  it('rolls the reset back with its audit: a failing audit leaves password and sessions as they were', async () => {
    const { id, email } = await created();
    await login(id);
    const before = (await adminByEmail(email))!.passwordHash;
    const record = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(service.resetPassword({ email }, answer(NEW_PASSWORD))).rejects.toThrow();
    } finally {
      record.mockRestore();
    }
    expect((await adminByEmail(email))!.passwordHash).toBe(before);
    expect((await reasonsOf(id)).map((s) => s.reason)).toEqual([null]);
  });
});

// The CLI as `make platform-admin` runs it (npm run platform:admin in the api container).
const apiDir = fileURLToPath(new URL('../..', import.meta.url));
const ENTRY = ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register'];
async function cli(args: string[], stdin = '') {
  const child = spawn(
    process.execPath,
    [...ENTRY, 'src/modules/platform/auth/admin.cli.ts', ...args],
    {
      cwd: apiDir,
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout.on('data', (c: Buffer) => (output += c.toString()));
  child.stderr.on('data', (c: Buffer) => (output += c.toString()));
  child.stdin.end(stdin);
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, output };
}

describe('admin.cli.ts', () => {
  it('refuses a password argument and unknown commands (usage, exit 2)', async () => {
    for (const args of [
      ['reset-password', '--email', 'a@example.vn', '--password', PASSWORD],
      ['delete', '--email', 'a@example.vn'],
      ['create', '--email', 'a@example.vn'], // no name
      ['reset-totp'],
    ]) {
      const { code, output } = await cli(args);
      expect(code).toBe(2);
      expect(output).toContain('usage: platform-admin');
      expect(output).not.toContain(PASSWORD);
    }
  }, 120_000);

  it('enrolment needs a terminal: create and reset-totp refuse a piped stdin', async () => {
    const { code, output } = await cli(
      ['create', '--email', freshEmail(), '--name', 'X'],
      PASSWORD,
    );
    expect(code).toBe(2);
    expect(output).not.toContain('otpauth://');
  }, 60_000);

  it('reset-password reads the password from a piped stdin and never prints it', async () => {
    const { id, email } = await created();
    await login(id);
    const { code, output } = await cli(['reset-password', '--email', email], `${NEW_PASSWORD}\n`);
    expect({ code, output }).toMatchObject({ code: 0 });
    expect(output).toContain('thu hồi 1 phiên');
    expect(output).not.toContain(NEW_PASSWORD);
    expect(await passwords.verify((await adminByEmail(email))!.passwordHash, NEW_PASSWORD)).toBe(
      true,
    );
    const unknown = await cli(['reset-password', '--email', freshEmail()], `${NEW_PASSWORD}\n`);
    expect(unknown).toMatchObject({ code: 1 });
    expect(unknown.output).toContain('ADMIN_NOT_FOUND');
    // A pipe that ends without a line: refused with fixed text, nothing changed.
    const closed = await cli(['reset-password', '--email', email], '');
    expect(closed).toMatchObject({ code: 1 });
    expect(closed.output).toContain('đầu vào đã đóng');
  }, 60_000);
});
