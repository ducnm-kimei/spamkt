// S0-07b: the audit event contract, without a database (CLAUDE.md invariants 3, 7 and 8). A closed
// catalogue of actions, strict per-action field allowlists, CHANGED fields stored only as the fixed
// marker, and fixed errors that never carry the rejected input.
import { inspect } from 'node:util';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTION_NAMES,
  AUDIT_ACTIONS,
  AUDIT_CHANGED,
  AuditError,
  sanitizeAuditEntry,
} from '../../src/modules/audit/audit-entry.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';

// Plaintext sentinels standing for each kind of value that must never reach audit storage.
const SENTINELS = {
  cookie: 'zpw_sek=COOKIE-SENTINEL-7f3a',
  token: 'TOKEN-SENTINEL-eyJhbGciOi',
  password: 'PASSWORD-SENTINEL-hunter2',
  phone: '0912345678',
  clinical: 'CLINICAL-SENTINEL dị ứng hải sản',
  message: 'MESSAGE-SENTINEL chị ơi lịch hẹn mai',
};
const SENTINEL_VALUES = Object.values(SENTINELS);
const user = () => ({ kind: 'user' as const, id: uuidv7() });

/** The error thrown by sanitizeAuditEntry, checked to be the fixed, input-free AUDIT_ENTRY_INVALID. */
function rejection(entry: unknown): AuditError {
  let caught: unknown;
  try {
    sanitizeAuditEntry(entry);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AuditError);
  const error = caught as AuditError;
  expect(error.code).toBe('AUDIT_ENTRY_INVALID');
  expect(error.message).toBe('the audit entry does not match the audit event contract');
  expect(error.cause).toBeUndefined();
  const text = `${error.message}${error.stack}${inspect(error, { showHidden: true, depth: 9 })}${JSON.stringify(error)}`;
  for (const sentinel of SENTINEL_VALUES) expect(text).not.toContain(sentinel);
  return error;
}

describe('audit action catalogue', () => {
  it('names and object types fit the audit_logs CHECK formats', () => {
    for (const name of AUDIT_ACTION_NAMES) {
      expect(name).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
      expect(`audit.${name}`).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
      expect(AUDIT_ACTIONS[name].objectType).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('covers every mandatory audit category (tenant-data skill, CLAUDE.md invariant 8)', () => {
    expect([...AUDIT_ACTION_NAMES].sort()).toEqual([
      'auth.login_failed',
      'auth.login_succeeded',
      'campaign.approved',
      'campaign.config_changed',
      'campaign.created',
      'campaign.stopped',
      'channel.connected',
      'channel.removed',
      'channel.rescanned',
      'conversation.deleted',
      'customer.clinical_viewed',
      'customer.exported',
      'customer.phone_viewed',
      'role.created',
      'role.deleted',
      'role.updated',
      'tenant.settings_changed',
      'user_role.assigned',
      'user_role.revoked',
    ]);
  });

  it('keeps Zalo connect, QR rescan and removal as three distinct actions on one object type', () => {
    const channel = AUDIT_ACTION_NAMES.filter((name) => name.startsWith('channel.'));
    expect(channel).toEqual(['channel.connected', 'channel.rescanned', 'channel.removed']);
    expect(new Set(channel.map((name) => AUDIT_ACTIONS[name].objectType))).toEqual(
      new Set(['channel_account']),
    );
    const id = uuidv7();
    const stored = channel.map(
      (action) => sanitizeAuditEntry({ action, actor: user(), objectId: id }).action,
    );
    expect(new Set(stored).size).toBe(3);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(AUDIT_ACTIONS)).toBe(true);
    expect(Object.isFrozen(AUDIT_ACTIONS['role.updated'].fields)).toBe(true);
  });
});

describe('sanitizeAuditEntry', () => {
  it('keeps allowlisted ids and codes and derives the object type from the action', () => {
    const actor = user();
    const roleId = uuidv7();
    const requestId = uuidv7();
    expect(
      sanitizeAuditEntry({
        action: 'user_role.assigned',
        actor,
        objectId: actor.id,
        after: { roleId, branchId: roleId },
        context: { ip: '2001:db8::1', device: 'mobile', requestId },
      }),
    ).toEqual({
      action: 'user_role.assigned',
      objectType: 'user',
      actor,
      objectId: actor.id,
      before: null,
      after: { roleId, branchId: roleId },
      context: { ip: '2001:db8::1', device: 'mobile', requestId },
    });
  });

  it('stores a CHANGED field only as the fixed marker, never revealing a Sensitive', () => {
    const boxes = SENTINEL_VALUES.map((value) => new Sensitive(value));
    const entry = sanitizeAuditEntry({
      action: 'campaign.config_changed',
      actor: { kind: 'system' },
      objectId: uuidv7(),
      before: { template: boxes[5], name: boxes[0], hourlyLimit: 20 },
      after: { template: AUDIT_CHANGED, audience: boxes[2], hourlyLimit: 10 },
    });
    expect(entry.before).toEqual({ template: AUDIT_CHANGED, name: AUDIT_CHANGED, hourlyLimit: 20 });
    expect(entry.after).toEqual({
      template: AUDIT_CHANGED,
      audience: AUDIT_CHANGED,
      hourlyLimit: 10,
    });
    expect(entry.actor).toEqual({ kind: 'system', id: null });
    const text = JSON.stringify(entry); // JSON-safe: no Sensitive survives
    for (const sentinel of SENTINEL_VALUES) expect(text).not.toContain(sentinel);
  });

  it('rejects a plain value in a CHANGED field instead of storing or masking plaintext', () => {
    for (const value of [...SENTINEL_VALUES, 'Sale cấp 2', '', 'đã thay đổi ']) {
      rejection({
        action: 'role.updated',
        actor: user(),
        objectId: uuidv7(),
        after: { name: value },
      });
    }
  });

  it.each([
    ['unknown action', { action: 'role.renamed' }],
    ['inherited action name', { action: 'toString' }],
    ['unknown field', { action: 'role.updated', after: { phone: SENTINELS.phone } }],
    ['unknown top-level key', { action: 'role.updated', message: SENTINELS.message }],
    ['caller-supplied tenant', { action: 'role.updated', tenantId: uuidv7() }],
    ['caller-supplied object type', { action: 'role.updated', objectType: 'customer' }],
    [
      'free text in a code list',
      { action: 'customer.clinical_viewed', after: { sections: [SENTINELS.clinical] } },
    ],
    ['phone in a code list', { action: 'customer.exported', after: { fields: [SENTINELS.phone] } }],
    [
      'URL in a code list',
      { action: 'tenant.settings_changed', after: { settingKeys: ['https://x.y/?t=1'] } },
    ],
    [
      'token as a permission grant',
      { action: 'role.updated', after: { permissions: [SENTINELS.token] } },
    ],
    ['grant without scope', { action: 'role.updated', after: { permissions: ['chat.view'] } }],
    [
      'Sensitive in a code field',
      { action: 'campaign.stopped', after: { reason: new Sensitive(SENTINELS.password) } },
    ],
    [
      'Sensitive as the whole after',
      { action: 'role.updated', after: new Sensitive(SENTINELS.cookie) },
    ],
    ['nested object', { action: 'role.updated', after: { permissions: [{ p: 'chat.view' }] } }],
    ['non-integer count', { action: 'customer.exported', after: { rowCount: 1.5 } }],
    [
      'oversized list',
      { action: 'customer.exported', after: { branchIds: Array(201).fill(uuidv7()) } },
    ],
    [
      'user-agent as device',
      { action: 'auth.login_succeeded', context: { device: 'Mozilla/5.0' } },
    ],
    ['bad IP', { action: 'auth.login_succeeded', context: { ip: SENTINELS.token } }],
    [
      'header in context',
      { action: 'auth.login_succeeded', context: { userAgent: 'Mozilla/5.0' } },
    ],
    ['non-uuid object id', { action: 'role.updated', objectId: SENTINELS.phone }],
  ])('rejects %s', (_case, fields) => {
    rejection({ actor: user(), ...fields });
  });

  it.each([
    ['user without id', { kind: 'user' }],
    ['unknown actor kind', { kind: 'admin', id: uuidv7() }],
    ['actor with a name', { kind: 'user', id: uuidv7(), name: SENTINELS.phone }],
  ])('rejects an actor: %s', (_case, actor) => {
    rejection({ action: 'auth.login_succeeded', actor });
  });

  it.each([null, undefined, 'role.updated', 42, [], new Sensitive(SENTINELS.cookie)])(
    'rejects a non-object entry (%#)',
    (entry) => {
      rejection(entry);
    },
  );
});
