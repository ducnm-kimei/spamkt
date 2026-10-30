// S1-13a: audit contracts of staff events: ids, counts and closed field names only; a chain-wide
// assignment is an explicit null branchId; no personal value, link or token is ever accepted.
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import { sanitizeAuditEntry } from '../../src/modules/audit/audit-entry.js';

const actor = () => ({ kind: 'user' as const, id: uuidv7() });
const rejects = (entry: unknown) =>
  expect(() => sanitizeAuditEntry(entry)).toThrow('does not match the audit event contract');

describe('staff audit events', () => {
  it('user.created keeps status and assignment count under the user id', () => {
    const userId = uuidv7();
    const entry = sanitizeAuditEntry({
      action: 'user.created',
      actor: actor(),
      objectId: userId,
      after: { status: 'invited', assignmentCount: 2 },
    });
    expect(entry.objectType).toBe('user');
    expect(entry.objectId).toBe(userId);
    expect(entry.after).toEqual({ status: 'invited', assignmentCount: 2 });
  });

  it('records name-only edits and identifier changes by closed field names', () => {
    const objectId = uuidv7();
    const base = { actor: actor(), objectId };
    expect(
      sanitizeAuditEntry({ ...base, action: 'user.updated', after: { fields: ['full_name'] } })
        .after,
    ).toEqual({ fields: ['full_name'] });
    expect(
      sanitizeAuditEntry({
        ...base,
        action: 'user.identifier_changed',
        after: { fields: ['phone', 'email'] },
      }).after,
    ).toEqual({ fields: ['phone', 'email'] });
    rejects({ ...base, action: 'user.identifier_changed', after: { fields: ['full_name'] } });
    rejects({ ...base, action: 'user.identifier_changed', after: { fields: [] } });
    rejects({ ...base, action: 'user.updated', after: { fields: ['0912345678'] } });
    rejects({ ...base, action: 'user.updated', after: { fields: ['phone'] } });
    rejects({ ...base, action: 'user.updated', after: { fields: [] } });
    rejects({ ...base, action: 'user.updated', after: { fields: ['full_name', 'full_name'] } });
    rejects({ ...base, action: 'user.identifier_changed', after: { fields: ['phone', 'phone'] } });
    rejects({
      action: 'user.created',
      actor: actor(),
      objectId,
      after: { status: 'invited', assignmentCount: 0 },
    });
  });

  it('refuses personal values, links, tokens and a non-user actor', () => {
    const objectId = uuidv7();
    for (const after of [
      { status: 'invited', phone: '+84912345678' },
      { status: 'invited', email: 'a@b.vn' },
      { status: 'invited', fullName: 'Nguyen Van A' },
      { status: 'invited', link: 'https://x.spa.localhost/a#t' },
      { status: 'invited', token: 'abc' },
      { status: 'active' },
    ])
      rejects({ action: 'user.created', actor: actor(), objectId, after });
    rejects({ action: 'user.created', actor: { kind: 'anonymous' }, objectId });
    rejects({ action: 'user.created', actor: actor() });
  });

  it('assignment events allow a null branchId for the chain-wide location, nothing else', () => {
    const objectId = uuidv7();
    const roleId = uuidv7();
    for (const action of ['user_role.assigned', 'user_role.revoked'] as const)
      expect(
        sanitizeAuditEntry({
          action,
          actor: actor(),
          objectId,
          after: { roleId, branchId: null },
        }).after,
      ).toEqual({ roleId, branchId: null });
    for (const action of ['user_role.assigned', 'user_role.revoked'] as const) {
      rejects({ action, actor: actor(), objectId, after: { roleId } });
      rejects({ action, actor: actor(), objectId });
    }
    rejects({
      action: 'user_role.assigned',
      actor: actor(),
      objectId,
      after: { roleId, branchId: 'chain' },
    });
    rejects({
      action: 'user_role.assigned',
      actor: actor(),
      objectId,
      after: { roleId, branchId: null, roleName: 'Owner' },
    });
  });
});
