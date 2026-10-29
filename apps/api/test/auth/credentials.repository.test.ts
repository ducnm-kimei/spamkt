// Login credential access (S1-07c; issue #194): lookup by normalised identifier among ACTIVE users
// of the transaction's tenant only, the users -> user_credentials lock order, lockout writes and
// arithmetic on the database clock, and the ESLint rule keeping every other source file away from
// user_credentials.
import { fileURLToPath } from 'node:url';
import { E164_PHONE_PATTERN, type LoginIdentifier, parseLoginIdentifier } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { ESLint } from 'eslint';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { E164_PHONE, userCredentials, users } from '../../src/db/schema/index.js';
import {
  clearExpiredLock,
  findLoginCredential,
  insertCredential,
  isLocked,
  lockCredentialForUnlock,
  lockLoginCredential,
  nextFailureState,
  RESET_LOCKOUT_STATE,
  saveLockoutState,
  savePasswordHash,
} from '../../src/modules/auth/credentials.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

// Syntactically valid argon2id PHC strings (test values, not hashes of real passwords).
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';
const OTHER_HASH = '$argon2id$v=19$m=19456,t=2,p=1$b3RoZXJzYWx0$b3RoZXJoYXNoaGFzaA';
const LOCKOUT = { failureThreshold: 5, baseSeconds: 900, maxSeconds: 86_400, maxLevel: 20 };
const id = (text: string): LoginIdentifier => parseLoginIdentifier(text)!;

/** A tenant with staff in every state; only `active` has a usable credential. */
async function staffedTenant(name: string) {
  const tenantId = await createTestTenant(name);
  const ids = { active: uuidv7(), invited: uuidv7(), disabled: uuidv7(), noCredential: uuidv7() };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values([
      {
        id: ids.active,
        tenantId,
        fullName: 'Lan',
        phoneE164: '+84912345678',
        email: 'lan@spa.vn',
        status: 'active',
      },
      { id: ids.invited, tenantId, fullName: 'Mai', phoneE164: '+84912345679' },
      {
        id: ids.disabled,
        tenantId,
        fullName: 'Cúc',
        email: 'cuc@spa.vn',
        status: 'disabled',
        disabledAt: new Date(),
      },
      { id: ids.noCredential, tenantId, fullName: 'Hoa', email: 'hoa@spa.vn', status: 'active' },
    ]);
    await tx.insert(userCredentials).values(
      [ids.active, ids.invited, ids.disabled].map((userId) => ({
        tenantId,
        userId,
        passwordHash: HASH,
      })),
    );
  });
  return { tenantId, ids };
}

afterAll(async () => {
  await closeDatabase();
});

describe('findLoginCredential', () => {
  it("finds an active user's credential by any written form of its phone or email", async () => {
    const { tenantId, ids } = await staffedTenant('Spa login');
    for (const text of ['0912 345 678', '+84912345678', 'LAN@spa.vn']) {
      const found = await withTenant(tenantId, (tx) => findLoginCredential(tx, id(text)));
      expect(found, text).toEqual({
        userId: ids.active,
        passwordHash: HASH,
        failedCount: 0,
        lockedUntil: null,
        lockoutLevel: 0,
        now: expect.any(Date) as Date,
      });
    }
  });

  it("reports the transaction's database clock as now", async () => {
    const { tenantId } = await staffedTenant('Spa clock');
    const [found, dbNow] = await withTenant(tenantId, async (tx) => {
      const row = await findLoginCredential(tx, id('lan@spa.vn'));
      const { rows } = await tx.execute<{ now: Date }>(sql`SELECT now() AS now`);
      return [row, new Date(rows[0]!.now)] as const;
    });
    expect(found?.now).toEqual(dbNow);
  });

  it('finds nothing for unknown, invited, disabled, credential-less or other-tenant identifiers', async () => {
    const [a, b] = [await staffedTenant('Spa A'), await staffedTenant('Spa B')];
    for (const text of ['0987654321', '0912345679', 'cuc@spa.vn', 'hoa@spa.vn'])
      expect(
        await withTenant(a.tenantId, (tx) => findLoginCredential(tx, id(text))),
        text,
      ).toBeUndefined();
    // An identifier that exists only in B: A neither finds nor locks it (RLS on both tables).
    const onlyB = uuidv7();
    await withTenant(b.tenantId, async (tx) => {
      await tx.insert(users).values({
        ...{ id: onlyB, tenantId: b.tenantId, fullName: 'Đào', status: 'active' },
        ...{ phoneE164: '+84933333333', email: 'onlyb@spa.vn' },
      });
      await tx
        .insert(userCredentials)
        .values({ tenantId: b.tenantId, userId: onlyB, passwordHash: HASH });
    });
    for (const text of ['0933 333 333', 'onlyb@spa.vn']) {
      expect(await withTenant(b.tenantId, (tx) => findLoginCredential(tx, id(text)))).toMatchObject(
        { userId: onlyB },
      );
      expect(
        await withTenant(a.tenantId, (tx) => findLoginCredential(tx, id(text))),
      ).toBeUndefined();
    }
    expect(await withTenant(a.tenantId, (tx) => lockLoginCredential(tx, onlyB))).toBeUndefined();
    expect(
      await withTenant(a.tenantId, (tx) => lockLoginCredential(tx, b.ids.active)),
    ).toBeUndefined();
    // Both have the same phone: each tenant resolves it to its own user.
    for (const t of [a, b])
      expect(
        (await withTenant(t.tenantId, (tx) => findLoginCredential(tx, id('0912345678'))))?.userId,
      ).toBe(t.ids.active);
  });
});

describe('lockLoginCredential and saveLockoutState', () => {
  it('re-reads under lock, sees a changed hash, and refuses a user disabled meanwhile', async () => {
    const { tenantId, ids } = await staffedTenant('Spa lock');
    await withTenant(tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ passwordHash: OTHER_HASH })
        .where(eq(userCredentials.userId, ids.active)),
    );
    const locked = await withTenant(tenantId, (tx) => lockLoginCredential(tx, ids.active));
    expect(locked?.passwordHash).toBe(OTHER_HASH);
    for (const userId of [ids.invited, ids.disabled, ids.noCredential, uuidv7()])
      expect(await withTenant(tenantId, (tx) => lockLoginCredential(tx, userId))).toBeUndefined();
  });

  it('serialises concurrent failed attempts: no increment is lost', async () => {
    const { tenantId, ids } = await staffedTenant('Spa race');
    const attempt = () =>
      withTenant(tenantId, async (tx) => {
        const row = await lockLoginCredential(tx, ids.active);
        await new Promise((resolve) => setTimeout(resolve, 20)); // hold the lock a little
        const next = nextFailureState(row!, row!.now, { ...LOCKOUT, failureThreshold: 100 });
        expect(await saveLockoutState(tx, ids.active, next.state)).toBe(true);
      });
    await Promise.all(Array.from({ length: 4 }, attempt));
    const after = await withTenant(tenantId, (tx) => findLoginCredential(tx, id('lan@spa.vn')));
    expect(after?.failedCount).toBe(4);
  });

  it("writes the lockout columns of the tenant's own row only", async () => {
    const [a, b] = [await staffedTenant('Spa A'), await staffedTenant('Spa B')];
    const until = new Date(Date.UTC(2026, 9, 24, 4, 0, 0));
    const state = { failedCount: 0, lockedUntil: until, lockoutLevel: 1 };
    expect(await withTenant(a.tenantId, (tx) => saveLockoutState(tx, a.ids.active, state))).toBe(
      true,
    );
    expect(await withTenant(a.tenantId, (tx) => saveLockoutState(tx, b.ids.active, state))).toBe(
      false,
    );
    expect(
      await withTenant(a.tenantId, (tx) => lockLoginCredential(tx, a.ids.active)),
    ).toMatchObject(state);
    expect(
      await withTenant(b.tenantId, (tx) => lockLoginCredential(tx, b.ids.active)),
    ).toMatchObject(RESET_LOCKOUT_STATE);
  });
});

describe('lockout arithmetic', () => {
  const now = new Date(Date.UTC(2026, 9, 24, 3, 0, 0));
  const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);

  it('locks on the 5th consecutive failure for 15 minutes, then doubles up to 24 hours', () => {
    let state = RESET_LOCKOUT_STATE;
    for (let i = 1; i <= 4; i++) {
      const next = nextFailureState(state, now, LOCKOUT);
      expect(next).toEqual({ state: { ...state, failedCount: i }, locked: false });
      state = next.state;
    }
    const fifth = nextFailureState(state, now, LOCKOUT);
    expect(fifth).toEqual({
      state: { failedCount: 0, lockedUntil: at(900), lockoutLevel: 1 },
      locked: true,
    });
    expect(isLocked(fifth.state, at(899))).toBe(true);
    expect(isLocked(fifth.state, at(900))).toBe(false);
    const durations = [];
    for (let level = 0; level <= 21; level++) {
      const next = nextFailureState(
        { failedCount: 4, lockedUntil: null, lockoutLevel: level },
        now,
        LOCKOUT,
      );
      durations.push((next.state.lockedUntil!.getTime() - now.getTime()) / 1000);
      expect(next.state.lockoutLevel).toBe(Math.min(level + 1, 20));
    }
    expect(durations.slice(0, 8)).toEqual([900, 1800, 3600, 7200, 14_400, 28_800, 57_600, 86_400]);
    expect(new Set(durations.slice(7))).toEqual(new Set([86_400]));
  });

  it('clears an expired lock once and keeps the escalation level', () => {
    const locked = { failedCount: 0, lockedUntil: at(900), lockoutLevel: 2 };
    expect(clearExpiredLock(locked, at(899))).toEqual({ state: locked, cleared: false });
    const cleared = clearExpiredLock(locked, at(900));
    expect(cleared).toEqual({ state: { ...locked, lockedUntil: null }, cleared: true });
    expect(clearExpiredLock(cleared.state, at(901))).toEqual({
      state: cleared.state,
      cleared: false,
    });
    // The next lock escalates from the kept level: 900 * 2^2 = 1 hour.
    const relock = nextFailureState({ ...cleared.state, failedCount: 4 }, at(901), LOCKOUT);
    expect(relock.state.lockedUntil).toEqual(at(901 + 3600));
  });
});

describe('insertCredential and reset', () => {
  it('inserts the first credential once; a reset replaces the hash and clears the lockout', async () => {
    const { tenantId, ids } = await staffedTenant('Spa activation');
    const fresh = uuidv7();
    await withTenant(tenantId, (tx) =>
      tx.insert(users).values({ id: fresh, tenantId, fullName: 'Nga', email: 'nga@spa.vn' }),
    );
    expect(await withTenant(tenantId, (tx) => insertCredential(tx, tenantId, fresh, HASH))).toBe(
      true,
    );
    const { rows: first } = await withTenant(tenantId, (tx) =>
      tx.execute<{ stamped: boolean }>(
        sql`SELECT password_changed_at IS NOT NULL AS stamped FROM user_credentials
            WHERE user_id = ${fresh}`,
      ),
    );
    expect(first[0]!.stamped).toBe(true);
    // invited users cannot log in: read the lockout state through the unlock lock
    expect(await withTenant(tenantId, (tx) => lockCredentialForUnlock(tx, fresh))).toEqual(
      RESET_LOCKOUT_STATE,
    );
    expect(
      await withTenant(tenantId, (tx) => insertCredential(tx, tenantId, fresh, OTHER_HASH)),
    ).toBe(false);
    const { rows: kept } = await withTenant(tenantId, (tx) =>
      tx.execute<{ password_hash: string }>(
        sql`SELECT password_hash FROM user_credentials WHERE user_id = ${fresh}`,
      ),
    );
    expect(kept[0]!.password_hash).toBe(HASH);
    const locked = new Date(Date.now() + 3_600_000);
    await withTenant(tenantId, async (tx) => {
      await saveLockoutState(tx, ids.active, {
        failedCount: 3,
        lockedUntil: locked,
        lockoutLevel: 2,
      });
      expect(await lockCredentialForUnlock(tx, ids.active)).toMatchObject({ lockoutLevel: 2 });
      expect(await savePasswordHash(tx, ids.active, OTHER_HASH)).toBe(true);
    });
    const after = await withTenant(tenantId, (tx) => lockLoginCredential(tx, ids.active));
    expect(after).toMatchObject({ passwordHash: OTHER_HASH, ...RESET_LOCKOUT_STATE });
  });
});

describe('fences', () => {
  it('the shared E.164 rule is the users.phone_e164 CHECK', () => {
    expect(E164_PHONE_PATTERN.source).toBe(E164_PHONE);
  });

  // The ESLint rule (eslint.config.mjs, credentials/no-credential-access) run by make lint.
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('../../../../', import.meta.url)) });
  const violations = async (code: string, filePath: string) => {
    const [result] = await eslint.lintText(code, { filePath });
    expect(result!.messages.filter((m) => m.fatal)).toEqual([]);
    return result!.messages.filter((m) => m.ruleId === 'credentials/no-credential-access').length;
  };
  const SCHEMA = "'../../db/schema/index.js'";
  const accesses = {
    import: `import { userCredentials } from ${SCHEMA};\nexport const t = userCredentials;\n`,
    alias: `import { userCredentials as c } from ${SCHEMA};\nexport const t = c;\n`,
    namespace: `import * as schema from ${SCHEMA};\nexport const t = schema.userCredentials;\n`,
    computed: `import * as schema from ${SCHEMA};\nexport const t = schema['userCredentials'];\n`,
    'relational query': 'export const q = (tx: any) => tx.query.userCredentials.findMany();\n',
    'raw SQL': "export const q = 'SELECT password_hash FROM user_credentials';\n",
    'sql template': 'export const q = (sql: any) => sql`SELECT * FROM user_credentials`;\n',
    're-export': `export { userCredentials } from ${SCHEMA};\n`,
  };

  it('ESLint refuses every form of access to user_credentials outside its repository', async () => {
    for (const file of [
      'apps/api/src/modules/users/users.repository.ts',
      'apps/api/src/modules/auth/login.service.ts',
      'apps/web/lib/x.ts',
      'packages/shared/src/x.ts',
    ])
      for (const [form, code] of Object.entries(accesses))
        expect(await violations(code, file), `${form} in ${file}`).toBeGreaterThan(0);
  });

  it('ESLint allows the repository, the schema, tests and comments', async () => {
    const allowed = [
      'apps/api/src/modules/auth/credentials.repository.ts',
      'apps/api/test/isolation/users-credentials.test.ts',
    ];
    for (const file of allowed)
      for (const code of Object.values(accesses)) expect(await violations(code, file)).toBe(0);
    const comment = '// reads user_credentials? no: userCredentials stays in its repository\n';
    expect(await violations(`${comment}export const x = 1;\n`, 'apps/api/src/main.ts')).toBe(0);
  });
});
