// Projection of audit rows for the API (S1-23a): what is shown as stored, what is masked, and that a
// strange stored row is normalized instead of failing the page. Pure functions, no database.
import { auditLogEntrySchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { sanitizeAuditEntry } from '../../src/modules/audit/audit-entry.js';
import {
  decodeCursor,
  publicValues,
  toEntry,
} from '../../src/modules/audit/audit-log.repository.js';

const ID = '018f0000-0000-7000-8000-000000000001';
const base = {
  id: ID,
  at: '2026-11-01T10:00:00.123456Z',
  actorKind: 'user',
  actorId: ID,
  actorName: 'Chu',
  action: 'role.updated',
  objectType: 'role',
  objectId: ID,
  before: null,
  after: null,
  ip: '203.0.113.7',
  device: 'mobile',
  requestId: ID,
};

describe('publicValues', () => {
  it('shows catalogue permissions, scopes and send-window times written through the contract', () => {
    const role = sanitizeAuditEntry({
      action: 'role.created',
      actor: { kind: 'user', id: ID },
      objectId: ID,
      after: {
        name: 'changed',
        permissions: [
          { permission: 'customer.view', scope: 'branch' },
          { permission: 'chat.view', scope: 'assigned' },
        ],
      },
    });
    expect(publicValues(role.after)).toEqual(role.after);
    const campaign = sanitizeAuditEntry({
      action: 'campaign.config_changed',
      actor: { kind: 'user', id: ID },
      objectId: ID,
      after: { sendWindowStart: '08:30', sendWindowEnd: '21:00', hourlyLimit: 30 },
    });
    expect(publicValues(campaign.after)).toEqual(campaign.after);
  });

  it('still masks free text, phones and tokens at those very positions', () => {
    const stored = {
      permissions: [{ permission: '0901234567', scope: 'Bearer abc.def' }],
      other: { permission: 'customer.viewer', scope: 'everything' },
      sendWindowStart: 'Di ung thuoc',
      sendWindowEnd: '+84901234567',
      sendWindowLate: '25:99',
    };
    expect(publicValues(stored)).toEqual({
      permissions: [{ permission: 'changed', scope: 'changed' }],
      other: { permission: 'changed', scope: 'changed' },
      sendWindowStart: 'changed',
      sendWindowEnd: 'changed',
      sendWindowLate: 'changed',
    });
  });
});

describe('publicValues keys', () => {
  it('keeps every value when several field names are invalid', () => {
    const out = publicValues({ 'a b': 1, 'c d': 2, 'e f': 3, ok: 4 });
    expect(out).toEqual({ changed: 1, changed_2: 2, changed_3: 3, ok: 4 });
  });
});

const cursorOf = (text: string) => Buffer.from(text).toString('base64url');
const W = '1793500000000|1793586400000';
describe('decodeCursor', () => {
  it('accepts a real instant with its window and id', () => {
    expect(decodeCursor(cursorOf(`2026-11-01T10:00:00.123456Z|${ID}|${W}`))).toEqual({
      at: '2026-11-01T10:00:00.123456Z',
      id: ID,
      from: 1793500000000,
      to: 1793586400000,
    });
  });

  it('rejects impossible calendar instants, a missing window and garbage', () => {
    for (const bad of [
      `2026-02-31T10:00:00.123456Z|${ID}|${W}`,
      `0000-01-01T00:00:00.000000Z|${ID}|${W}`,
      `2026-11-01T24:00:00.000000Z|${ID}|${W}`,
      `2026-13-01T10:00:00.000000Z|${ID}|${W}`,
      `2026-11-01T10:00:00.123456Z|${ID}`,
      `2026-11-01T10:00:00.123456Z|${ID}|1793586400000|1793500000000`,
      `2026-11-01T10:00:00.123456Z|not-an-id|${W}`,
      'x',
    ]) {
      expect(decodeCursor(cursorOf(bad)), bad).toBeUndefined();
    }
  });
});

describe('toEntry', () => {
  it('keeps the customer actor and network context but never a staff name', () => {
    const entry = toEntry({ ...base, actorKind: 'customer', actorId: ID, actorName: 'Chu' });
    expect(entry.actor).toEqual({ kind: 'customer', id: ID, name: null });
    expect(entry).toMatchObject({ ip: base.ip, device: base.device });
    expect(auditLogEntrySchema.safeParse(entry).success).toBe(true);
  });

  it('truncates a staff actor name to 200 characters', () => {
    expect(toEntry({ ...base, actorName: 'n'.repeat(1000) }).actor.name).toHaveLength(200);
  });

  it('hides ip and device of platform, system and gateway actors', () => {
    for (const actorKind of ['platform', 'system', 'gateway']) {
      const e = toEntry({ ...base, actorKind, actorName: null });
      expect([e.ip, e.device, e.actor.id], actorKind).toEqual([null, null, null]);
    }
    expect(toEntry(base)).toMatchObject({ ip: '203.0.113.7', device: 'mobile' });
    expect(toEntry({ ...base, actorKind: 'anonymous', actorId: null }).ip).toBe('203.0.113.7');
  });

  it('normalizes an unexpected row so the response schema still parses', () => {
    const odd = toEntry({
      ...base,
      actorKind: 'robot',
      actorId: 'not-an-id',
      action: 'Bad Action ' + 'x'.repeat(500),
      objectType: '0901234567',
      objectId: 'zzz',
      requestId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      actorName: 'n'.repeat(1000),
      before: ['not', 'an', 'object'],
    });
    expect(auditLogEntrySchema.safeParse(odd).success).toBe(true);
    expect(odd).toMatchObject({
      actor: { kind: 'system', id: null },
      action: 'changed',
      objectType: 'changed',
      objectId: null,
      before: null,
      ip: null,
      requestId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });
    expect(odd.actor.name).toBeNull();
  });
});
