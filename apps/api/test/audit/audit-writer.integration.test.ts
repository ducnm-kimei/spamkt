// S0-07b: AuditWriter.record(tx, entry) against the real database as spa_app (CLAUDE.md invariants
// 1, 7 and 8). The business change, the outbox event and the audit row commit or roll back together
// because record runs one statement in the caller's withTenant transaction; tenant_id comes from
// that transaction; sensitive values never reach either table, an error or the process output.
// spa_app can delete neither table's rows, so every test uses fresh UUID v7 tenants (RLS hides
// them from each other) and looks rows up by id; no test assumes an empty table.
import { inspect } from 'node:util';
import { eq, notLike, sql } from 'drizzle-orm';
import { v7 as realV7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import {
  AUDIT_ACTION_NAMES,
  AUDIT_CHANGED,
  AuditError,
} from '../../src/modules/audit/audit-entry.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, DbAccessError, type Tx, withTenant } from '../../src/platform/db/index.js';
import { failureOf, spyClientQueries } from '../support/db.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

// record's id generator, so one test can force a duplicate id (a failure inside the statement).
const ids = vi.hoisted(() => ({ next: undefined as string | undefined }));
vi.mock('uuid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('uuid')>();
  return {
    ...actual,
    v7: (...args: Parameters<typeof actual.v7>) => {
      const forced = ids.next;
      ids.next = undefined;
      return forced ?? actual.v7(...args);
    },
  };
});

const writer = new AuditWriter();
const SENTINELS = [
  'zpw_sek=COOKIE-SENTINEL-7f3a',
  'TOKEN-SENTINEL-eyJhbGciOi',
  'PASSWORD-SENTINEL-hunter2',
  '0912345678',
  'CLINICAL-SENTINEL dị ứng hải sản',
  'MESSAGE-SENTINEL chị ơi lịch hẹn mai',
];

const roleUpdated = (objectId = realV7()) => ({
  action: 'role.updated' as const,
  actor: { kind: 'user' as const, id: realV7() },
  objectId,
  before: { permissions: [{ permission: 'chat.view' as const, scope: 'own' as const }] },
  after: {
    permissions: [{ permission: 'chat.view' as const, scope: 'branch' as const }],
    name: AUDIT_CHANGED as typeof AUDIT_CHANGED,
  },
  context: { ip: '203.0.113.7', device: 'desktop' as const, requestId: realV7() },
});

/** The outbox event, the audit rows and the branch of the given ids, as tenantId sees them. */
async function stored(tenantId: string, eventId: string, branchId?: string) {
  return withTenant(tenantId, async (tx) => ({
    events: await tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, eventId)),
    audits: await tx
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.outboxEventId, eventId)),
    branches: branchId
      ? await tx.select().from(schema.branches).where(eq(schema.branches.id, branchId))
      : [],
  }));
}

/** Every outbox/audit row of the tenant, as JSON text (looks for leaked plaintext). */
// A provisioned tenant starts with the platform's own audit rows and outbox events
// (provision_tenant: platform.tenant.booking_defaults_applied and platform.tenant.created, S16-11b);
// the tests below look at what the writer adds on top, so every platform.tenant.* row is left out.
const PROVISION_ACTIONS = 'platform.tenant.%';
const PROVISION_EVENTS = 'audit.platform.tenant.%';

async function dump(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute(sql`
      SELECT (SELECT coalesce(json_agg(o), '[]') FROM outbox_events o
               WHERE o.event_type NOT LIKE ${PROVISION_EVENTS})::text AS events,
             (SELECT coalesce(json_agg(a), '[]') FROM audit_logs a
               WHERE a.action NOT LIKE ${PROVISION_ACTIONS})::text AS audits`);
    return JSON.stringify(rows);
  });
}

// A distinct name per call: active branch names are unique per tenant (S1-04a), and the tests
// share one tenant.
let branchSeq = 0;
const addBranch = (tx: Tx, tenantId: string) =>
  tx
    .insert(schema.branches)
    .values({ tenantId, name: `CS audit ${++branchSeq}` })
    .returning({ id: schema.branches.id });

describe('AuditWriter.record (S0-07b)', () => {
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    tenantA = await createProvisionedTenantId();
    tenantB = await createProvisionedTenantId();
  });

  afterEach(() => {
    ids.next = undefined;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  describe('atomicity with the business transaction', () => {
    it('commits a customer self-view in both audit storage and the outbox', async () => {
      const id = realV7();
      const actor = { kind: 'customer' as const, id };
      const event = await withTenant(tenantA, (tx) =>
        writer.record(tx, { action: 'customer.clinical_viewed', actor, objectId: id }),
      );
      const { events, audits } = await stored(tenantA, event.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorKind: 'customer',
        actorId: id,
        action: 'customer.clinical_viewed',
        objectId: id,
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: 'audit.customer.clinical_viewed',
        payload: { actor },
      });
    });

    it('rolls back a customer self-view and its outbox event after a business failure', async () => {
      const id = realV7();
      let eventId = '';
      const boom = new Error('business step failed');
      const error = await failureOf(() =>
        withTenant(tenantA, async (tx) => {
          eventId = (
            await writer.record(tx, {
              action: 'customer.clinical_viewed',
              actor: { kind: 'customer', id },
              objectId: id,
            })
          ).id;
          throw boom;
        }),
      );
      expect(error).toBe(boom);
      expect(eventId).not.toBe('');
      expect(await stored(tenantA, eventId)).toEqual({ events: [], audits: [], branches: [] });
    });

    it('a customer viewing another record aborts the transaction even if the error is caught', async () => {
      const tenant = await createProvisionedTenantId();
      let branchId = '';
      let caught: unknown;
      const error = await failureOf(() =>
        withTenant(tenant, async (tx) => {
          branchId = (await addBranch(tx, tenant))[0]!.id;
          caught = await failureOf(() =>
            writer.record(tx, {
              action: 'customer.clinical_viewed',
              actor: { kind: 'customer', id: realV7() },
              objectId: realV7(),
            }),
          );
        }),
      );
      expect(caught).toBeInstanceOf(AuditError);
      expect(caught).toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
      expect(error).toBeInstanceOf(DbAccessError);
      expect(error).toMatchObject({ code: 'TX_ABORTED' });
      expect(await dump(tenant)).toBe(JSON.stringify([{ events: '[]', audits: '[]' }]));
      expect((await stored(tenant, realV7(), branchId)).branches).toEqual([]);
    });

    it('commits the business change, the outbox event and its audit row together', async () => {
      const entry = roleUpdated();
      const { branchId, event } = await withTenant(tenantA, async (tx) => {
        const [branch] = await addBranch(tx, tenantA);
        return { branchId: branch!.id, event: await writer.record(tx, entry) };
      });
      const { events, audits, branches } = await stored(tenantA, event.id, branchId);
      expect(branches).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(audits).toHaveLength(1);
      const [outbox] = events;
      const [audit] = audits;
      expect(outbox).toMatchObject({
        id: event.id,
        tenantId: tenantA,
        eventType: 'audit.role.updated',
        payloadVersion: 1,
        publishedAt: null,
        payload: {
          action: 'role.updated',
          actor: { kind: 'user', id: entry.actor.id },
          object: { type: 'role', id: entry.objectId },
          before: entry.before,
          after: entry.after,
        },
      });
      // The request context is on the audit row only, never in the published payload.
      expect(Object.keys(outbox!.payload as object).sort()).toEqual([
        'action',
        'actor',
        'after',
        'before',
        'object',
      ]);
      expect(audit).toEqual({
        id: event.id,
        tenantId: tenantA,
        createdAt: outbox!.createdAt,
        outboxEventId: event.id,
        actorKind: 'user',
        actorId: entry.actor.id,
        action: 'role.updated',
        objectType: 'role',
        objectId: entry.objectId,
        before: entry.before,
        after: entry.after,
        ip: '203.0.113.7',
        device: 'desktop',
        requestId: entry.context.requestId,
      });
      // Exact UTC text with microseconds; the Date of the ORM row only has milliseconds.
      expect(event.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
      expect(new Date(event.createdAt).getTime()).toBe(outbox!.createdAt.getTime());
    });

    it('returns created_at exactly: (tenant_id, created_at, id) finds the audit row', async () => {
      const spy = spyClientQueries();
      const { events, sent, txNow } = await withTenant(tenantA, async (tx) => {
        const before = spy.calls.length;
        const events = [
          await writer.record(tx, roleUpdated()),
          await writer.record(tx, roleUpdated()),
        ];
        const sent = spy.calls.slice(before).map((call) => call.text);
        const { rows } = await tx.execute<{ at: string }>(sql`
          SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
        return { events, sent, txNow: rows[0]!.at };
      });
      spy.restore();
      const found = await withTenant(tenantA, async (tx) =>
        Promise.all(
          events.map(async (e) => {
            const { rows } = await tx.execute<{ n: number }>(sql`
              SELECT count(*)::int AS n FROM audit_logs
               WHERE tenant_id = ${tenantA}::uuid AND created_at = ${e.createdAt}::timestamptz
                 AND id = ${e.id}::uuid`);
            const { rows: outbox } = await tx.execute<{ n: number }>(sql`
              SELECT count(*)::int AS n FROM outbox_events
               WHERE created_at = ${e.createdAt}::timestamptz AND id = ${e.id}::uuid`);
            return [rows[0]!.n, outbox[0]!.n];
          }),
        ),
      );
      expect(found).toEqual([
        [1, 1],
        [1, 1],
      ]);
      // Both events share the transaction timestamp (DEFAULT now()), so it is the exact expected value.
      expect(events.map((e) => e.createdAt)).toEqual([txNow, txNow]);
      // The clock can land on a whole millisecond, so precision is also pinned without depending on
      // it: the writer returns the column itself with microseconds (US), and both columns keep them.
      expect(sent).toHaveLength(2);
      for (const text of sent) {
        expect(text).toMatch(
          /to_char\(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS\.US"Z"'\)\s+AS created_at/,
        );
      }
      const { rows: columns } = await withTenant(tenantA, (tx) =>
        tx.execute<{ table: string; precision: number }>(sql`
          SELECT table_name AS "table", datetime_precision::int AS precision
            FROM information_schema.columns
           WHERE table_schema = 'public' AND column_name = 'created_at'
             AND table_name IN ('audit_logs', 'outbox_events')
           ORDER BY table_name`),
      );
      expect(columns).toEqual([
        { table: 'audit_logs', precision: 6 },
        { table: 'outbox_events', precision: 6 },
      ]);
    });

    it('a failure after record rolls back all three', async () => {
      let eventId = '';
      let branchId = '';
      const boom = new Error('business step failed');
      const error = await failureOf(() =>
        withTenant(tenantA, async (tx) => {
          branchId = (await addBranch(tx, tenantA))[0]!.id;
          eventId = (await writer.record(tx, roleUpdated())).id;
          throw boom;
        }),
      );
      expect(error).toBe(boom);
      expect(eventId).not.toBe('');
      expect(await stored(tenantA, eventId, branchId)).toEqual({
        events: [],
        audits: [],
        branches: [],
      });
    });

    it('a failure before record leaves nothing', async () => {
      const tenant = await createProvisionedTenantId();
      let branchId = '';
      await failureOf(() =>
        withTenant(tenant, async (tx) => {
          branchId = (await addBranch(tx, tenant))[0]!.id;
          throw new Error('before audit');
        }),
      );
      const counts = await withTenant(tenant, async (tx) => ({
        events: (
          await tx
            .select()
            .from(schema.outboxEvents)
            .where(notLike(schema.outboxEvents.eventType, PROVISION_EVENTS))
        ).length,
        audits: (
          await tx
            .select()
            .from(schema.auditLogs)
            .where(notLike(schema.auditLogs.action, PROVISION_ACTIONS))
        ).length,
        branches: (await tx.select().from(schema.branches).where(eq(schema.branches.id, branchId)))
          .length,
      }));
      expect(counts).toEqual({ events: 0, audits: 0, branches: 0 });
    });

    it('a failure inside the audit statement rolls back the business change too, with a fixed error', async () => {
      const existing = await withTenant(tenantA, (tx) => writer.record(tx, roleUpdated()));
      let branchId = '';
      const entry = roleUpdated(); // built first: it draws ids too
      const error = await failureOf(() =>
        withTenant(tenantA, async (tx) => {
          branchId = (await addBranch(tx, tenantA))[0]!.id;
          ids.next = existing.id; // duplicate outbox id: the statement fails (23505)
          await writer.record(tx, entry);
        }),
      );
      expect(error).toBeInstanceOf(AuditError);
      expect(error).toMatchObject({ code: 'AUDIT_DB_FAILED', sqlState: '23505' });
      expect((error as AuditError).message).toBe('writing the audit event failed');
      expect((error as AuditError).cause).toBeUndefined();
      const text = inspect(error, { showHidden: true, depth: 9 });
      for (const leak of ['INSERT', 'outbox_events', existing.id, tenantA]) {
        expect(text).not.toContain(leak);
      }
      const { branches, audits } = await stored(tenantA, existing.id, branchId);
      expect(branches).toEqual([]);
      expect(audits).toHaveLength(1); // the earlier event only
    });
  });

  describe('one statement in the caller transaction', () => {
    it('sends exactly one statement and writes one audit row per event, both in the caller transaction', async () => {
      const spy = spyClientQueries();
      const result = await withTenant(tenantA, async (tx) => {
        const before = spy.calls.length;
        const event = await writer.record(tx, roleUpdated());
        const sent = spy.calls.slice(before).map((call) => call.text);
        const { rows } = await tx.execute<{ same: boolean }>(sql`
          SELECT bool_and(xmin::text = (txid_current() % 4294967296)::text) AS same FROM (
            SELECT xmin FROM outbox_events WHERE id = ${event.id}
            UNION ALL SELECT xmin FROM audit_logs WHERE outbox_event_id = ${event.id}) r`);
        return { event, sent, sameTx: rows[0]?.same };
      });
      spy.restore();
      expect(result.sent).toHaveLength(1);
      expect(result.sent[0]).toMatch(/^\s*WITH event AS \(\s*INSERT INTO outbox_events/);
      expect(result.sameTx).toBe(true);
      const { audits } = await stored(tenantA, result.event.id);
      expect(audits).toHaveLength(1);
    });

    it('keeps TX_SETTLED for a handle whose withTenant has finished, writing nothing', async () => {
      let settled: Tx | undefined;
      await withTenant(tenantA, async (tx) => {
        settled = tx;
      });
      const spy = spyClientQueries();
      const error = await failureOf(() => writer.record(settled!, roleUpdated()));
      spy.restore();
      expect(error).toBeInstanceOf(DbAccessError);
      expect((error as DbAccessError).code).toBe('TX_SETTLED');
      expect(spy.calls).toEqual([]);
    });

    it('an invalid entry aborts the caller transaction: catching AuditError cannot commit the business change', async () => {
      const tenant = await createProvisionedTenantId();
      const spy = spyClientQueries();
      let branchId = '';
      let caught: unknown;
      const error = await failureOf(() =>
        withTenant(tenant, async (tx) => {
          branchId = (await addBranch(tx, tenant))[0]!.id;
          caught = await failureOf(() =>
            writer.record(tx, { ...roleUpdated(), objectId: undefined } as never),
          );
          // The caller swallows the AuditError and tries to carry on and commit.
        }),
      );
      const sent = spy.calls.filter((call) => call.text.includes('outbox_events'));
      spy.restore();
      expect(caught).toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
      expect(error).toBeInstanceOf(DbAccessError);
      expect((error as DbAccessError).code).toBe('TX_ABORTED');
      expect(sent).toEqual([]);
      const counts = await withTenant(tenant, async (tx) => ({
        branches: (await tx.select().from(schema.branches).where(eq(schema.branches.id, branchId)))
          .length,
        audits: (
          await tx
            .select()
            .from(schema.auditLogs)
            .where(notLike(schema.auditLogs.action, PROVISION_ACTIONS))
        ).length,
      }));
      expect(counts).toEqual({ branches: 0, audits: 0 });
    });

    it('rejects a standalone-only action in record, aborting the transaction', async () => {
      const error = await failureOf(() =>
        withTenant(tenantA, (tx) =>
          writer.record(tx, {
            action: 'auth.login_failed',
            actor: { kind: 'anonymous' },
          } as never),
        ),
      );
      expect(error).toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
    });
  });

  describe('tenant isolation', () => {
    it('takes tenant_id from the transaction; another tenant sees nothing', async () => {
      const event = await withTenant(tenantB, (tx) => writer.record(tx, roleUpdated()));
      const own = await stored(tenantB, event.id);
      expect(own.events.map((e) => e.tenantId)).toEqual([tenantB]);
      expect(own.audits.map((a) => a.tenantId)).toEqual([tenantB]);
      expect(await stored(tenantA, event.id)).toEqual({ events: [], audits: [], branches: [] });
    });

    it('rejects an entry that names a tenant, writing nothing for either tenant', async () => {
      const tenant = await createProvisionedTenantId();
      const error = await failureOf(() =>
        withTenant(tenant, (tx) =>
          writer.record(tx, { ...roleUpdated(), tenantId: tenantA } as never),
        ),
      );
      expect(error).toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
      expect(await dump(tenant)).toBe(JSON.stringify([{ events: '[]', audits: '[]' }]));
    });
  });

  describe('sensitive values', () => {
    it('stores Sensitive changes only as the marker, in neither table, error nor process output', async () => {
      const userId = realV7();
      const tenant = await createProvisionedTenantId();
      const written: string[] = [];
      for (const stream of [process.stdout, process.stderr]) {
        const original = stream.write.bind(stream);
        vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: never[]) => {
          written.push(String(chunk));
          return original(chunk as string, ...rest);
        }) as never);
      }
      const [cookie, token, password, phone, clinical, message] = SENTINELS.map(
        (s) => new Sensitive(s),
      );
      const errors: unknown[] = [];
      await withTenant(tenant, async (tx) => {
        await writer.record(tx, {
          action: 'campaign.config_changed',
          actor: { kind: 'user', id: userId },
          objectId: realV7(),
          before: { template: message, name: clinical, audience: phone },
          after: { template: AUDIT_CHANGED, name: token, audience: password, hourlyLimit: 20 },
        });
        await writer.record(tx, {
          action: 'tenant.settings_changed',
          actor: { kind: 'user', id: realV7() },
          objectId: tenant,
          after: { displayName: cookie, lockScreenPrivacy: true },
        });
      });
      // Plaintext where only ids/codes or the marker are allowed: rejected (each aborts its own
      // transaction), nothing stored.
      for (const value of SENTINELS) {
        errors.push(
          await failureOf(() =>
            withTenant(tenant, (tx) =>
              writer.record(tx, {
                action: 'tenant.settings_changed',
                actor: { kind: 'user', id: userId },
                objectId: tenant,
                after: { displayName: value as never, settingKeys: [value] },
              }),
            ),
          ),
        );
      }
      vi.restoreAllMocks();
      const text = await dump(tenant);
      // The marker as a whole JSON string (escaped once more by dump), not within action names.
      expect(text.split(`\\"${AUDIT_CHANGED}\\"`).length - 1).toBe(2 * 6 + 2); // both tables
      expect(errors.every((e) => (e as AuditError).code === 'AUDIT_ENTRY_INVALID')).toBe(true);
      const output = `${text}${written.join('')}${errors.map((e) => inspect(e, { showHidden: true })).join('')}`;
      for (const sentinel of SENTINELS) expect(output).not.toContain(sentinel);
    });
  });

  describe('action catalogue', () => {
    it('stores every action with its own event type, action and object type', async () => {
      const tenant = await createProvisionedTenantId();
      const actor = { kind: 'user' as const, id: realV7() };
      const recorded = await withTenant(tenant, async (tx) => {
        const out: { action: string; id: string }[] = [];
        for (const action of AUDIT_ACTION_NAMES) {
          if (action === 'auth.login_failed') continue; // standalone only
          if (
            action === 'appointment_reminder.queued' ||
            action === 'appointment_reminder.skipped'
          ) {
            const reminder = {
              actor: { kind: 'system' as const },
              objectId: realV7(),
            };
            const after = { kind: 'reminder_2h' as const, reminderId: realV7() };
            const { id } = await writer.record(
              tx,
              action === 'appointment_reminder.skipped'
                ? { ...reminder, action, after: { ...after, reasonCode: 'kind_disabled' } }
                : { ...reminder, action, after },
            );
            out.push({ action, id });
            continue;
          }
          if (action === 'customer.consent_granted' || action === 'customer.consent_withdrawn') {
            // S13-04a: the customer records the portal clinical-view consent on themselves.
            const objectId = realV7();
            const { id } = await writer.record(tx, {
              action,
              actor: { kind: 'customer' as const, id: objectId },
              objectId,
              after: {
                consentId: realV7(),
                kind: 'portal_clinical_view' as const,
                method: 'customer_app' as const,
                textVersion: 'v1',
              },
            });
            out.push({ action, id });
            continue;
          }
          if (action === 'appointment.requested') {
            // S12-01b: only the customer actor may request an appointment from the portal.
            const { id } = await writer.record(tx, {
              action,
              actor: { kind: 'customer' as const, id: realV7() },
              objectId: realV7(),
              after: { source: 'customer_app' as const },
            });
            out.push({ action, id });
            continue;
          }
          if (action === 'customer.package_auto_used') {
            // S13-01a: only the system actor records an automatic package usage.
            const { id } = await writer.record(tx, {
              action,
              actor: { kind: 'system' as const },
              objectId: realV7(),
              after: {
                appointmentId: realV7(),
                customerId: realV7(),
                itemId: realV7(),
                usageId: realV7(),
                completed: true,
              },
            });
            out.push({ action, id });
            continue;
          }
          if (action === 'customer.package_expired') {
            // S31-04: only the system actor records a package expiry.
            const { id } = await writer.record(tx, {
              action,
              actor: { kind: 'system' as const },
              objectId: realV7(),
              after: { customerId: realV7(), itemCount: 1, expiredSessions: 2 },
            });
            out.push({ action, id });
            continue;
          }
          if (action === 'inventory.auto_deducted') {
            const objectId = realV7();
            const { id } = await writer.record(tx, {
              action,
              actor: { kind: 'system' },
              objectId,
              after: {
                appointmentId: objectId,
                documentId: null,
                reasonCode: null,
                lineCount: 0,
                deductedCount: 0,
                pendingCount: 0,
              },
            });
            out.push({ action, id });
            continue;
          }
          if (
            action.startsWith('portal.') &&
            action !== 'portal.settings_changed' &&
            action !== 'portal.code_issued' &&
            action !== 'portal.code_revealed' &&
            action !== 'portal.code_delivered'
          ) {
            // S11-03a: customer-portal actions carry their own actor kinds and closed-enum fields.
            const proof = { purpose: 'reset' as const, source: 'remote' as const };
            const portal =
              action === 'portal.login_failed'
                ? { actor: { kind: 'anonymous' as const }, after: { reason: 'locked' as const } }
                : action === 'portal.proof_consumed' || action === 'portal.proof_invalidated'
                  ? { actor: { kind: 'anonymous' as const }, after: proof }
                  : action === 'portal.register_conflict'
                    ? {
                        actor: { kind: 'anonymous' as const },
                        after: { reason: 'owners_differ' as const, source: 'remote' as const },
                      }
                    : action === 'portal.registered'
                      ? {
                          actor: { kind: 'customer' as const, id: realV7() },
                          after: {
                            via: 'created' as const,
                            source: 'remote' as const,
                            phoneAdded: true,
                            uidAdded: true,
                            globalIdAdded: false,
                          },
                        }
                      : action === 'portal.sessions_revoked'
                        ? { actor, after: { reason: 'staff' as const, count: 1 } }
                        : action === 'portal.push_subscription_changed'
                          ? {
                              actor: { kind: 'customer' as const, id: realV7() },
                              after: { action: 'registered' as const },
                            }
                          : {
                              actor: { kind: 'customer' as const, id: realV7() },
                              after: undefined,
                            };
            const { id } = await writer.record(tx, {
              action,
              objectId: realV7(),
              ...portal,
            } as Parameters<typeof writer.record>[1]);
            out.push({ action, id });
            continue;
          }
          const after =
            action === 'auth.session_revoked'
              ? { reason: 'self' }
              : action.startsWith('user_role.')
                ? { branchId: null }
                : action === 'customer.identity_changed'
                  ? { action: 'added', kind: 'phone', identityId: realV7() }
                  : action === 'portal.code_issued'
                    ? {
                        purpose: 'register' as const,
                        source: 'counter' as const,
                        customerId: realV7(),
                        origin: 'customer' as const,
                      }
                    : action === 'portal.code_revealed'
                      ? { customerId: realV7() }
                      : action === 'portal.code_delivered'
                        ? { origin: 'conversation' as const, delivery: 'sent' as const }
                        : undefined;
          const who = action === 'user.password_set' ? { kind: 'anonymous' } : actor;
          const entry = { action, actor: who, objectId: realV7(), after } as Parameters<
            typeof writer.record
          >[1];
          out.push({ action, id: (await writer.record(tx, entry)).id });
        }
        return out;
      });
      const failed = await writer.recordStandalone(tenant, {
        action: 'auth.login_failed',
        actor: { kind: 'anonymous' },
      });
      recorded.push({ action: 'auth.login_failed', id: failed.id });
      const rows = await withTenant(tenant, async (tx) => {
        const { rows: r } = await tx.execute<{ id: string; event_type: string; action: string }>(
          sql`SELECT a.id, o.event_type, a.action FROM audit_logs a
                JOIN outbox_events o ON (o.tenant_id, o.id) = (a.tenant_id, a.outbox_event_id)
               WHERE a.action NOT LIKE ${PROVISION_ACTIONS}`,
        );
        return r;
      });
      expect(rows).toHaveLength(AUDIT_ACTION_NAMES.length);
      for (const { action, id } of recorded) {
        expect(rows).toContainEqual({ id, event_type: `audit.${action}`, action });
      }
      expect(new Set(rows.map((r) => r.action)).size).toBe(AUDIT_ACTION_NAMES.length);
    });
  });

  describe('recordStandalone (failure-path events)', () => {
    it('commits a failed login although the failed operation rolls back', async () => {
      const tenant = await createProvisionedTenantId();
      let branchId = '';
      const failure = new Error('invalid credentials');
      let event: { id: string } | undefined;
      try {
        await withTenant(tenant, async (tx) => {
          branchId = (await addBranch(tx, tenant))[0]!.id; // stands for the login attempt's writes
          throw failure;
        });
      } catch (error) {
        expect(error).toBe(failure);
        event = await writer.recordStandalone(tenant, {
          action: 'auth.login_failed',
          actor: { kind: 'anonymous' },
          after: { method: 'password', reason: 'unknown_user' },
          context: { ip: 'fe80::1%eth0', requestId: '11111111-1111-1111-1111-111111111111' },
        });
      }
      const { events, audits, branches } = await stored(tenant, event!.id, branchId);
      expect(branches).toEqual([]);
      expect(events).toHaveLength(1);
      expect(audits).toEqual([
        expect.objectContaining({
          actorKind: 'anonymous',
          actorId: null,
          objectId: null,
          action: 'auth.login_failed',
          after: { method: 'password', reason: 'unknown_user' },
          ip: 'fe80::1',
          requestId: '11111111-1111-1111-1111-111111111111',
        }),
      ]);
    });

    it('accepts failure-path actions only, and refuses to nest in an open transaction', async () => {
      const notStandalone = await failureOf(() =>
        writer.recordStandalone(tenantA, roleUpdated() as never),
      );
      expect(notStandalone).toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
      const unknownWithId = await failureOf(() =>
        writer.recordStandalone(tenantA, {
          action: 'auth.login_failed',
          actor: { kind: 'anonymous' },
          objectId: realV7(),
          after: { reason: 'unknown_user' },
        }),
      );
      expect(unknownWithId).toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
      const nested = await failureOf(() =>
        withTenant(tenantA, () =>
          writer.recordStandalone(tenantA, {
            action: 'auth.login_failed',
            actor: { kind: 'anonymous' },
          }),
        ),
      );
      expect(nested).toMatchObject({ code: 'TX_NESTED' });
    });
  });
});
