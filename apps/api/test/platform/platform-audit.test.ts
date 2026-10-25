// Platform audit contract and writer (S1-15c; US-AUD-03; CLAUDE.md invariants 7 and 8), against
// the Compose Postgres as spa_platform. Rows written here stay (platform_audit_logs is append-only)
// and are told apart by fresh admin ids or request ids.
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { platformAdmins, platformAuditLogs } from '../../src/db/schema/index.js';
import { AuditError } from '../../src/modules/audit/audit-entry.js';
import {
  PLATFORM_AUDIT_ACTIONS,
  sanitizePlatformAuditEntry,
} from '../../src/modules/platform/audit/platform-audit-entry.js';
import { PlatformAuditWriter } from '../../src/modules/platform/audit/platform-audit-writer.js';
import {
  closeDatabase,
  type Tx,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { errorSqlState, failureOf } from '../support/db.js';

const writer = new PlatformAuditWriter();
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

const newAdmin = async () => {
  const id = uuidv7();
  await withPlatform((tx) =>
    tx.insert(platformAdmins).values({
      id,
      email: `audit-${id}@example.vn`,
      fullName: 'Quản trị',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
    }),
  );
  return id;
};
const rowsOf = (adminId: string) =>
  withPlatform((tx) =>
    tx
      .select({
        action: platformAuditLogs.action,
        targetTenantId: platformAuditLogs.targetTenantId,
        before: platformAuditLogs.before,
        after: platformAuditLogs.after,
        ip: platformAuditLogs.ip,
        requestId: platformAuditLogs.requestId,
      })
      .from(platformAuditLogs)
      .where(eq(platformAuditLogs.adminId, adminId)),
  );
const invalid = async (run: () => unknown) => {
  const error = await failureOf(run);
  expect(error).toBeInstanceOf(AuditError);
  expect((error as AuditError).code).toBe('AUDIT_ENTRY_INVALID');
  expect((error as Error).message).not.toMatch(/@|secret|123456/);
};

afterAll(async () => {
  await closeDatabase();
});

describe('sanitizePlatformAuditEntry', () => {
  const adminId = uuidv7();

  it('keeps only catalogued, bounded fields and lenient context', () => {
    expect(
      sanitizePlatformAuditEntry({
        action: 'platform.auth.login_succeeded',
        adminId,
        after: { method: 'password_totp', sessionId: adminId },
        context: { ip: '::ffff:10.0.0.7', requestId: 'not a request id' },
      }),
    ).toEqual({
      action: 'platform.auth.login_succeeded',
      adminId,
      after: { method: 'password_totp', sessionId: adminId },
      ip: '10.0.0.7',
      requestId: null,
    });
    expect(Object.keys(PLATFORM_AUDIT_ACTIONS).every((a) => a.startsWith('platform.'))).toBe(true);
  });

  it.each([
    ['self', 'admin'],
    ['refresh_reuse', 'system'],
    ['password_changed', 'cli'],
    ['totp_reset', 'cli'],
    ['admin_disabled', 'cli'],
    ['admin_disabled', 'admin'],
  ] as const)('accepts a %s revocation by %s', (reason, actor) => {
    const after = { sessionId: adminId, reason, by: actor };
    expect(
      sanitizePlatformAuditEntry({ action: 'platform.auth.session_revoked', adminId, after }).after,
    ).toEqual(after);
  });

  it('stores no after for a field-less action, and accepts disable / enable', () => {
    expect(
      sanitizePlatformAuditEntry({
        action: 'platform.admin.created',
        adminId,
        after: { by: 'cli' },
      }).after,
    ).toEqual({ by: 'cli' });
    for (const entry of [
      { action: 'platform.admin.disabled', adminId, after: { by: 'cli', revokedSessions: 2 } },
      { action: 'platform.admin.enabled', adminId, after: { by: 'admin' } },
    ] as const) {
      expect(sanitizePlatformAuditEntry(entry).after).toEqual(entry.after);
    }
  });

  it.each<[string, unknown]>([
    ['an unknown action', { action: 'platform.auth.impersonated', adminId }],
    ['a tenant action', { action: 'auth.login_succeeded', adminId }],
    ['no admin where required', { action: 'platform.auth.logout', after: { sessionId: adminId } }],
    ['a malformed admin id', { action: 'platform.admin.created', adminId: 'root' }],
    // The submitted identifier, password or code never fit the contract.
    [
      'the submitted email',
      {
        action: 'platform.auth.login_failed',
        after: { reason: 'unknown_admin', email: 'root@example.vn' },
      },
    ],
    [
      'a TOTP code',
      {
        action: 'platform.auth.login_failed',
        adminId,
        after: { reason: 'totp_failed', code: '123456' },
      },
    ],
    ['a free-text reason', { action: 'platform.auth.login_failed', after: { reason: 'secret' } }],
    ['a failure without a reason', { action: 'platform.auth.login_failed', adminId }],
    [
      'an admin id with an anonymous reason',
      { action: 'platform.auth.login_failed', adminId, after: { reason: 'unknown_admin' } },
    ],
    [
      'no admin id with a known-account reason',
      { action: 'platform.auth.login_failed', after: { reason: 'invalid_credentials' } },
    ],
    [
      'an unknown revoke reason',
      {
        action: 'platform.auth.session_revoked',
        adminId,
        after: { sessionId: adminId, reason: 'manager' },
      },
    ],
    [
      'a negative count',
      { action: 'platform.admin.totp_reset', adminId, after: { by: 'cli', revokedSessions: -1 } },
    ],
    // Every field of an action is required.
    [
      'a success without its session',
      { action: 'platform.auth.login_succeeded', adminId, after: { method: 'password_totp' } },
    ],
    ['a logout without after', { action: 'platform.auth.logout', adminId }],
    ['a reset without its count', { action: 'platform.admin.password_reset', adminId, after: {} }],
    [
      'a disable without its actor',
      { action: 'platform.admin.disabled', adminId, after: { revokedSessions: 1 } },
    ],
    ['a creation without its actor', { action: 'platform.admin.created', adminId, after: {} }],
    [
      'a reset without its actor',
      {
        action: 'platform.admin.password_reset',
        adminId,
        after: { revokedSessions: 1 },
      },
    ],
    // The actor of a revocation is fixed by its reason.
    [
      'a revocation without its actor',
      {
        action: 'platform.auth.session_revoked',
        adminId,
        after: { sessionId: adminId, reason: 'self' },
      },
    ],
    ...(
      [
        ['self', 'system'],
        ['refresh_reuse', 'admin'],
        ['password_changed', 'admin'],
        ['totp_reset', 'system'],
        ['admin_disabled', 'system'],
      ] as const
    ).map(([reason, actor]): [string, unknown] => [
      `a ${reason} revocation by ${actor}`,
      {
        action: 'platform.auth.session_revoked',
        adminId,
        after: { sessionId: adminId, reason, by: actor },
      },
    ]),
    ['an extra top-level field', { action: 'platform.admin.created', adminId, before: {} }],
    ['a target tenant', { action: 'platform.admin.created', adminId, targetTenantId: adminId }],
    ['not an object', 'platform.admin.created'],
  ])('rejects %s (AUDIT_ENTRY_INVALID, no input in the error)', async (_, entry) => {
    await invalid(() => sanitizePlatformAuditEntry(entry));
  });
});

describe('PlatformAuditWriter.record', () => {
  it('writes the row in the caller transaction: tenant-free, server-stamped, sanitized', async () => {
    const adminId = await newAdmin();
    const requestId = uuidv7();
    const recorded = await withPlatform((tx) =>
      writer.record(tx, {
        action: 'platform.admin.password_reset',
        adminId,
        after: { by: 'cli', revokedSessions: 2 },
        context: { ip: '192.0.2.1', requestId },
      }),
    );
    expect(recorded.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(await rowsOf(adminId)).toEqual([
      {
        action: 'platform.admin.password_reset',
        targetTenantId: null,
        before: null,
        after: { by: 'cli', revokedSessions: 2 },
        ip: '192.0.2.1',
        requestId,
      },
    ]);
  });

  it('rolls back with the state change it audits', async () => {
    const adminId = await newAdmin();
    const error = await failureOf(() =>
      withPlatform(async (tx) => {
        await writer.record(tx, {
          action: 'platform.admin.created',
          adminId,
          after: { by: 'cli' },
        });
        throw new Error('later step failed');
      }),
    );
    expect((error as Error).message).toBe('later step failed');
    expect(await rowsOf(adminId)).toEqual([]);
  });

  it('aborts the caller transaction on an invalid entry, even if the error is swallowed', async () => {
    const adminId = await newAdmin();
    const error = await failureOf(() =>
      withPlatform(async (tx: Tx) => {
        await tx
          .update(platformAdmins)
          .set({ failedCount: 7 })
          .where(eq(platformAdmins.id, adminId));
        await writer
          .record(tx, { action: 'platform.auth.impersonated', adminId } as never)
          .catch(() => undefined);
      }),
    );
    expect(errorSqlState(error)).toBe('TX_ABORTED');
    const [admin] = await withPlatform((tx) =>
      tx
        .select({ failedCount: platformAdmins.failedCount })
        .from(platformAdmins)
        .where(eq(platformAdmins.id, adminId)),
    );
    expect(admin).toEqual({ failedCount: 0 });
  });

  it('refuses a tenant context (withPlatformTenant): PLATFORM_AUDIT_CONTEXT, nothing commits', async () => {
    const adminId = await newAdmin();
    let caught: unknown;
    const error = await failureOf(() =>
      withPlatformTenant(uuidv7(), async (tx) => {
        await tx
          .update(platformAdmins)
          .set({ failedCount: 4 })
          .where(eq(platformAdmins.id, adminId));
        await writer
          .record(tx, { action: 'platform.admin.created', adminId, after: { by: 'cli' } })
          .catch((e: unknown) => (caught = e));
      }),
    );
    expect(caught).toBeInstanceOf(AuditError);
    expect((caught as AuditError).code).toBe('PLATFORM_AUDIT_CONTEXT');
    expect(errorSqlState(error)).toBe('TX_ABORTED');
    expect(await rowsOf(adminId)).toEqual([]);
    const [admin] = await withPlatform((tx) =>
      tx
        .select({ failedCount: platformAdmins.failedCount })
        .from(platformAdmins)
        .where(eq(platformAdmins.id, adminId)),
    );
    expect(admin).toEqual({ failedCount: 0 });
  });

  it('refuses the standalone failure event inside a transaction', async () => {
    await invalid(() =>
      withPlatform((tx) =>
        writer.record(tx, {
          action: 'platform.auth.login_failed',
          after: { reason: 'unknown_admin' },
        } as never),
      ),
    );
  });

  it('maps a database failure to AUDIT_DB_FAILED with the SQLSTATE only', async () => {
    const error = await failureOf(() =>
      withPlatform((tx) =>
        writer.record(tx, {
          action: 'platform.admin.created',
          adminId: uuidv7(),
          after: { by: 'cli' },
        }),
      ),
    );
    expect(error).toBeInstanceOf(AuditError);
    expect(error).toMatchObject({ code: 'AUDIT_DB_FAILED', sqlState: '23503' });
    expect((error as Error).message).toBe('writing the audit event failed');
  });
});

describe('PlatformAuditWriter.recordStandalone', () => {
  it('commits a failed login on its own: no admin for an unknown email', async () => {
    const requestId = uuidv7();
    await writer.recordStandalone({
      action: 'platform.auth.login_failed',
      after: { reason: 'unknown_admin' },
      context: { requestId },
    });
    const rows = await withPlatform((tx) =>
      tx
        .select({ adminId: platformAuditLogs.adminId, after: platformAuditLogs.after })
        .from(platformAuditLogs)
        .where(eq(platformAuditLogs.requestId, requestId)),
    );
    expect(rows).toEqual([{ adminId: null, after: { reason: 'unknown_admin' } }]);
  });

  it('records the known admin for a wrong TOTP', async () => {
    const adminId = await newAdmin();
    await writer.recordStandalone({
      action: 'platform.auth.login_failed',
      adminId,
      after: { reason: 'totp_failed' },
    });
    expect((await rowsOf(adminId)).map((r) => r.after)).toEqual([{ reason: 'totp_failed' }]);
  });

  it('accepts failure events only, and never inside another transaction (TX_NESTED)', async () => {
    await invalid(() =>
      writer.recordStandalone({ action: 'platform.admin.created', adminId: uuidv7() } as never),
    );
    const nested = await failureOf(() =>
      withTenant(uuidv7(), () =>
        writer.recordStandalone({
          action: 'platform.auth.login_failed',
          after: { reason: 'rate_limited' },
        }),
      ),
    );
    expect(errorSqlState(nested)).toBe('TX_NESTED');
  });
});
