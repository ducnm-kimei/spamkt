// Super Admin credential access (S1-15d; US-ADM-01; Q-16 (a)) against the Compose Postgres as
// spa_platform: lookup of ACTIVE admins by normalised email, the row lock, atomic TOTP-step
// consumption (also concurrent), lockout writes on the database clock, enrolment and CLI resets.
// spa_platform cannot delete admins: those written here stay behind with fresh emails.
import { normalizeEmail } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { platformAdmins } from '../../src/db/schema/index.js';
import {
  clearExpiredLock,
  isLocked,
  nextFailureState,
} from '../../src/modules/auth/credentials.repository.js';
import {
  consumeTotpStep,
  findLoginAdmin,
  insertAdmin,
  lockAdminByEmail,
  lockLoginAdmin,
  markAdminLoggedIn,
  replaceAdminPassword,
  replaceAdminTotp,
  saveAdminLockoutState,
} from '../../src/modules/platform/auth/admins.repository.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';

const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
const OTHER_HASH = '$argon2id$v=19$m=19456,t=2,p=1$b3RoZXI$b3RoZXI';
const LOCKOUT = { failureThreshold: 3, baseSeconds: 900, maxSeconds: 86_400, maxLevel: 20 };
const STEP = 59_000_000;

const enroll = async () => {
  const email = normalizeEmail(`  Admin-${uuidv7()}@Example.VN `)!;
  const chosen = uuidv7(); // chosen before the insert: the TOTP envelope is bound to it
  const id = await withPlatform((tx) =>
    insertAdmin(tx, {
      id: chosen,
      email,
      fullName: 'Quản trị nền tảng',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
      confirmedStep: STEP,
    }),
  );
  expect(id).toBe(chosen);
  return { id: id!, email };
};
const read = (id: string) =>
  withPlatform(async (tx) => {
    const [row] = await tx.select().from(platformAdmins).where(eq(platformAdmins.id, id));
    return row!;
  });

afterAll(async () => {
  await closeDatabase();
});

describe('enrolment and lookup', () => {
  it('creates an active admin with its confirmed step; a taken email writes nothing', async () => {
    const { id, email } = await enroll();
    expect(email).toMatch(/^admin-.*@example\.vn$/);
    expect(await read(id)).toMatchObject({ status: 'active', lastTotpStep: STEP, failedCount: 0 });
    const again = await withPlatform((tx) =>
      insertAdmin(tx, {
        id: uuidv7(),
        email,
        fullName: 'Khác',
        passwordHash: OTHER_HASH,
        totpSecretEnc: randomBytes(52),
        confirmedStep: STEP,
      }),
    );
    expect(again).toBeUndefined();
    expect((await read(id)).passwordHash).toBe(HASH);
  });

  it('inserts only a UUID v7 id (v4 or malformed: RangeError, nothing sent)', async () => {
    for (const id of ['00000000-0000-4000-8000-000000000000', 'root', '']) {
      const error = await failureOf(() =>
        withPlatform((tx) =>
          insertAdmin(tx, {
            id,
            email: `v7-${uuidv7()}@example.vn`,
            fullName: 'X',
            passwordHash: HASH,
            totpSecretEnc: randomBytes(52),
            confirmedStep: STEP,
          }),
        ),
      );
      expect(error).toBeInstanceOf(RangeError);
    }
  });

  it('finds and locks active admins only, with the database clock', async () => {
    const { id, email } = await enroll();
    const found = await withPlatform((tx) => findLoginAdmin(tx, email));
    expect(found).toMatchObject({ adminId: id, passwordHash: HASH, lastTotpStep: STEP });
    expect(found!.totpSecretEnc).toBeInstanceOf(Buffer);
    expect(Math.abs(found!.now.getTime() - Date.now())).toBeLessThan(60_000);
    expect(await withPlatform((tx) => findLoginAdmin(tx, `x${email}`))).toBeUndefined();
    await withPlatform((tx) =>
      tx.update(platformAdmins).set({ status: 'disabled' }).where(eq(platformAdmins.id, id)),
    );
    expect(await withPlatform((tx) => findLoginAdmin(tx, email))).toBeUndefined();
    expect(await withPlatform((tx) => lockLoginAdmin(tx, id))).toBeUndefined();
    // CLI resets still find a disabled account.
    expect(await withPlatform((tx) => lockAdminByEmail(tx, email))).toBe(id);
    expect(await withPlatform((tx) => lockAdminByEmail(tx, `x${email}`))).toBeUndefined();
  });
});

describe('consumeTotpStep', () => {
  it('accepts a step once, also under concurrent logins, and never an older one', async () => {
    const { id } = await enroll();
    expect(await withPlatform((tx) => consumeTotpStep(tx, id, STEP))).toBe(false); // enrolment's
    const results = await Promise.all(
      Array.from({ length: 6 }, () => withPlatform((tx) => consumeTotpStep(tx, id, STEP + 1))),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await withPlatform((tx) => consumeTotpStep(tx, id, STEP - 1))).toBe(false);
    expect(await withPlatform((tx) => consumeTotpStep(tx, id, STEP + 2))).toBe(true);
    expect((await read(id)).lastTotpStep).toBe(STEP + 2);
  });

  it('consumes nothing for a disabled admin and refuses a malformed step', async () => {
    const { id } = await enroll();
    await withPlatform((tx) =>
      tx.update(platformAdmins).set({ status: 'disabled' }).where(eq(platformAdmins.id, id)),
    );
    expect(await withPlatform((tx) => consumeTotpStep(tx, id, STEP + 5))).toBe(false);
    // The DB bound (0 <= step < 2^40) is checked before anything is sent, on every write path.
    const secret = randomBytes(52);
    const newAdmin = (confirmedStep: number) => ({
      id: uuidv7(),
      email: `bound-${uuidv7()}@example.vn`,
      fullName: 'X',
      passwordHash: HASH,
      totpSecretEnc: secret,
      confirmedStep,
    });
    for (const step of [-1, 1.5, Number.NaN, 2 ** 40, 2 ** 53]) {
      for (const write of [
        () => withPlatform((tx) => consumeTotpStep(tx, id, step)),
        () => withPlatform((tx) => insertAdmin(tx, newAdmin(step))),
        () => withPlatform((tx) => replaceAdminTotp(tx, id, secret, step)),
      ]) {
        expect(await failureOf(write)).toBeInstanceOf(RangeError);
      }
    }
    expect((await read(id)).lastTotpStep).toBe(STEP);
    expect(await withPlatform((tx) => insertAdmin(tx, newAdmin(2 ** 40 - 1)))).toBeDefined();
  });
});

describe('lockout state', () => {
  it('serialises concurrent failures under the row lock: no lost increment, then a lock', async () => {
    const { id } = await enroll();
    const fail = () =>
      withPlatform(async (tx) => {
        const row = await lockLoginAdmin(tx, id);
        const { state } = clearExpiredLock(row!, row!.now);
        await saveAdminLockoutState(tx, id, nextFailureState(state, row!.now, LOCKOUT).state);
      });
    await Promise.all([fail(), fail()]);
    expect((await read(id)).failedCount).toBe(2);
    await fail();
    const locked = await read(id);
    expect(locked).toMatchObject({ failedCount: 0, lockoutLevel: 1 });
    expect(isLocked(locked, new Date())).toBe(true);
  });

  it('clears the lockout and stamps last_login_at after a successful login', async () => {
    const { id } = await enroll();
    await withPlatform((tx) =>
      saveAdminLockoutState(tx, id, {
        failedCount: 2,
        lockedUntil: new Date(Date.now() - 1000),
        lockoutLevel: 3,
      }),
    );
    // updated_at and last_login_at come from the database clock: the transaction's now().
    const [stamps] = await withPlatform(async (tx) => {
      expect(await markAdminLoggedIn(tx, id)).toBe(true);
      return tx
        .select({
          sameClock: sql<boolean>`${platformAdmins.updatedAt} = now() AND ${platformAdmins.lastLoginAt} = now()`,
        })
        .from(platformAdmins)
        .where(eq(platformAdmins.id, id));
    });
    expect(stamps).toEqual({ sameClock: true });
    const row = await read(id);
    expect(row).toMatchObject({ failedCount: 0, lockedUntil: null, lockoutLevel: 0 });
    expect(await withPlatform((tx) => markAdminLoggedIn(tx, uuidv7()))).toBe(false);
  });
});

describe('CLI resets', () => {
  it('replaces the password and clears the lockout', async () => {
    const { id } = await enroll();
    await withPlatform((tx) =>
      saveAdminLockoutState(tx, id, {
        failedCount: 0,
        lockedUntil: new Date(Date.now() + 60_000),
        lockoutLevel: 2,
      }),
    );
    expect(await withPlatform((tx) => replaceAdminPassword(tx, id, OTHER_HASH))).toBe(true);
    expect(await read(id)).toMatchObject({
      passwordHash: OTHER_HASH,
      lockedUntil: null,
      lockoutLevel: 0,
    });
  });

  it('replaces the TOTP secret, restarts the step in one UPDATE and clears the lockout', async () => {
    const { id } = await enroll();
    await withPlatform((tx) => consumeTotpStep(tx, id, STEP + 10));
    await withPlatform((tx) =>
      saveAdminLockoutState(tx, id, {
        failedCount: 2,
        lockedUntil: new Date(Date.now() + 60_000),
        lockoutLevel: 4,
      }),
    );
    const secret = randomBytes(52);
    expect(await withPlatform((tx) => replaceAdminTotp(tx, id, secret, STEP + 3))).toBe(true);
    const row = await read(id);
    expect(row.totpSecretEnc.equals(secret)).toBe(true);
    expect(row).toMatchObject({
      lastTotpStep: STEP + 3,
      failedCount: 0,
      lockedUntil: null,
      lockoutLevel: 0,
    });
    expect(await withPlatform((tx) => consumeTotpStep(tx, id, STEP + 3))).toBe(false);
    expect(await withPlatform((tx) => consumeTotpStep(tx, id, STEP + 4))).toBe(true);
  });
});
