// Projection of audit rows for the API (S1-23a): what is shown as stored, what is masked, and that a
// strange stored row is normalized instead of failing the page. Pure functions, no database.
import { auditLogEntrySchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { sanitizeAuditEntry } from '../../src/modules/audit/audit-entry.js';
import { publicValues, toEntry } from '../../src/modules/audit/audit-log.repository.js';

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

describe('toEntry', () => {
  it('hides ip and device of platform, system and gateway actors', () => {
    for (const actorKind of ['platform', 'system', 'gateway']) {
      const e = toEntry({ ...base, actorKind, actorName: null });
      expect([e.ip, e.device], actorKind).toEqual([null, null]);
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
    expect(odd.actor.name).toHaveLength(200);
  });
});
