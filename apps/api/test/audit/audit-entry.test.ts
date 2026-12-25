// S0-07b: the audit event contract, without a database (CLAUDE.md invariants 3, 7 and 8). A closed
// catalogue of actions, strict per-action field allowlists, CHANGED fields stored only as the fixed
// marker, and fixed errors that never carry the rejected input.
import { inspect } from 'node:util';
import { MAX_PAYMENT_VND, ORDER_RETURN_LINES_MAX } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTION_NAMES,
  AUDIT_ACTIONS,
  AUDIT_CHANGED,
  type AuditEntry,
  AuditError,
  SEGMENT_CHANGED_FIELDS,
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
      'appointment.acknowledged',
      'appointment.created', // S4-07b
      'appointment.overlap_override', // S18-02b
      'appointment.requested', // S12-01b
      'appointment.status_changed', // S4-08a
      'appointment.updated',
      'appointment.walk_in_created', // S30-02a
      'appointment_reminder.queued',
      'appointment_reminder.skipped',
      'auth.lockout_cleared',
      'auth.login_failed',
      'auth.login_succeeded',
      'auth.logout',
      'auth.session_revoked',
      'billing.voucher_catalog_changed', // S32-04
      'booking.package_catalog_changed', // S13-08a
      'booking.package_catalog_imported', // S13-08a
      'booking_link.created', // S4-09a
      'branch.archived',
      'branch.booking_defaults_applied', // S16-11b
      'branch.booking_settings_changed', // S4-05d2
      'branch.created',
      'branch.updated',
      'campaign.approved',
      'campaign.cancelled', // S6-08b
      'campaign.config_changed',
      'campaign.created',
      'campaign.paused', // S6-08b
      'campaign.rejected', // S6-08c
      'campaign.resumed', // S6-08c
      'campaign.stopped',
      'campaign.submitted', // S6-08b
      'channel.connected',
      'channel.removed',
      'channel.rescanned',
      'channel.sync_requested',
      'channel_account.branches_changed', // S15-03b
      'conversation.deleted',
      'conversation.phone_viewed',
      'customer.assignee_added',
      'customer.assignee_removed',
      'customer.balance_grant_closed', // S32-02d
      'customer.balance_granted', // S32-02d
      'customer.clinical_changed',
      'customer.clinical_metrics_saved', // S13-03a
      'customer.clinical_viewed',
      'customer.clinical_visibility_changed', // S13-03a
      'customer.consent_changed',
      'customer.consent_granted', // S13-04a
      'customer.consent_withdrawn', // S13-04a
      'customer.created',
      'customer.exported',
      'customer.identity_changed',
      'customer.import_downloaded', // match import
      'customer.import_row_decided', // segment upload
      'customer.import_segmented', // segment upload
      'customer.imported', // S7-14b
      'customer.match_imported', // match import
      'customer.merged',
      'customer.opt_out_changed',
      'customer.order_cancelled', // S19-03a
      'customer.order_created', // S19-03a
      'customer.order_returned', // S33-03c
      'customer.package_adjusted', // S13-01a
      'customer.package_auto_used', // S13-01a
      'customer.package_cancelled', // S13-01a
      'customer.package_conversion_reversed', // S33-01b
      'customer.package_converted', // S33-01b
      'customer.package_created', // S13-01a
      'customer.package_expired', // S31-04
      'customer.package_updated', // S13-01a
      'customer.payment_recorded', // S19-04a
      'customer.payment_reversed', // S19-04a
      'customer.phone_viewed',
      'customer.tag_added',
      'customer.tag_removed',
      'customer.updated',
      'customer.zalo_link', // S34-02a
      'customer.zalo_lookup', // S34-02a
      'customer_field_def.changed',
      'customer_tag_def.changed',
      'internal_note.deleted',
      'inventory.auto_deducted',
      'inventory.document_posted',
      'inventory.document_reversed',
      'inventory.min_levels_changed',
      'inventory.norms_replaced',
      'inventory.pending_issue_resolved',
      'inventory.product_catalog_imported', // S25-04b
      'inventory.product_changed',
      'inventory.product_price_changed',
      'inventory.purchase_order_changed',
      'inventory.purchase_order_received',
      'inventory.settings_changed',
      'inventory.supplier_changed',
      'inventory.warehouse_changed',
      'message.recalled_viewed',
      'notification_settings.changed',
      'portal.code_delivered', // S24-03a2
      'portal.code_issued', // S11-06a
      'portal.code_revealed', // S24-03a2
      'portal.login', // S11-03a
      'portal.login_failed',
      'portal.logout',
      'portal.password_changed',
      'portal.password_reset',
      'portal.proof_consumed',
      'portal.proof_invalidated',
      'portal.push_subscription_changed', // S12-03b
      'portal.register_conflict', // S11-05a
      'portal.registered',
      'portal.sessions_revoked',
      'portal.settings_changed',
      'push.subscription_changed',
      'quick_reply.changed',
      'resource.changed', // S4-05d
      'role.created',
      'role.deleted',
      'role.updated',
      'segment.changed', // S6-07a
      'service.changed', // S4-05c
      'shift.changed', // S5-05b
      'shift_swap.cancelled', // S5-06c
      'shift_swap.decided', // S5-06c
      'shift_swap.requested', // S5-06c
      'shift_template.changed', // S5-05a
      'staff_skill.changed', // S4-05e
      'tenant.settings_changed',
      'time_off.cancelled',
      'time_off.created_by_manager',
      'time_off.decided',
      'time_off.requested',
      'user.activation_link_created',
      'user.created',
      'user.disabled',
      'user.enabled',
      'user.identifier_changed',
      'user.password_changed',
      'user.password_reset_link_created',
      'user.password_set',
      'user.updated',
      'user_role.assigned',
      'user_role.revoked',
    ]);
  });

  it('keeps Zalo connect, QR rescan, phone sync and removal as distinct actions on one object type', () => {
    const channel = AUDIT_ACTION_NAMES.filter((name) => name.startsWith('channel.'));
    expect(channel).toEqual([
      'channel.connected',
      'channel.rescanned',
      'channel.sync_requested',
      'channel.removed',
    ]);
    expect(new Set(channel.map((name) => AUDIT_ACTIONS[name].objectType))).toEqual(
      new Set(['channel_account']),
    );
    const id = uuidv7();
    const stored = channel.map(
      (action) => sanitizeAuditEntry({ action, actor: user(), objectId: id }).action,
    );
    expect(new Set(stored).size).toBe(4);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(AUDIT_ACTIONS)).toBe(true);
    expect(Object.isFrozen(AUDIT_ACTIONS['role.updated'].fields)).toBe(true);
  });
});

describe('sanitizeAuditEntry', () => {
  it('records portal target ids and distinct field codes without business content', () => {
    const entry = {
      action: 'portal.settings_changed',
      actor: user(),
      objectId: uuidv7(),
      after: { target: 'tenant', targetId: uuidv7(), fields: ['enabled'] },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      objectType: 'portal_settings',
      after: entry.after,
    });
    for (const fields of [
      [],
      ['enabled', 'enabled'],
      ['displayName'],
      Array.from({ length: 21 }, (_, i) => `field_${i}`),
    ]) {
      rejection({ ...entry, after: { ...entry.after, fields } });
    }
    rejection({ ...entry, after: { ...entry.after, target: 'customer' } });
    rejection({ ...entry, actor: { kind: 'system' } });
  });
  describe('customer portal authentication (S11-03a)', () => {
    const customer = () => ({ kind: 'customer' as const, id: uuidv7() });
    const proof = { purpose: 'reset', source: 'remote' };
    it.each(['portal.login', 'portal.logout', 'portal.password_reset', 'portal.password_changed'])(
      'records %s by the customer on its account',
      (action) => {
        const actor = customer();
        expect(sanitizeAuditEntry({ action, actor, objectId: uuidv7() })).toMatchObject({
          objectType: 'customer_account',
          actor,
        });
        rejection({ action, actor: { kind: 'anonymous' }, objectId: uuidv7() });
        rejection({ action, actor: user(), objectId: uuidv7() });
        rejection({ action, actor, objectId: uuidv7(), after: { phone: SENTINELS.phone } });
      },
    );
    it('records portal.push_subscription_changed by the customer with the closed action only (S12-03b)', () => {
      const entry = {
        action: 'portal.push_subscription_changed',
        actor: customer(),
        objectId: uuidv7(),
        after: { action: 'registered' },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'customer_push_subscription',
        after: { action: 'registered' },
      });
      expect(sanitizeAuditEntry({ ...entry, after: { action: 'removed' } }).after).toEqual({
        action: 'removed',
      });
      rejection({ ...entry, actor: user() });
      rejection({ ...entry, actor: { kind: 'anonymous' } });
      rejection({ ...entry, actor: { kind: 'system' } });
      rejection({ ...entry, after: { action: 'evicted' } });
      rejection({ ...entry, after: { action: 'registered', endpoint: 'https://push.example/x' } });
      // before/after keys are optional for every audit action (partial strict object): omitted is valid.
      expect(sanitizeAuditEntry({ ...entry, after: undefined }).after).toBeNull();
      rejection({ ...entry, objectId: undefined });
    });
    it('records a locked login failure by an anonymous caller and nothing else', () => {
      const entry = {
        action: 'portal.login_failed',
        actor: { kind: 'anonymous' },
        objectId: uuidv7(),
        after: { reason: 'locked' },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_account' });
      rejection({ ...entry, after: { reason: 'wrong_password' } });
      rejection({ ...entry, actor: customer() });
      rejection({ ...entry, objectId: undefined });
    });
    it.each(['portal.proof_consumed', 'portal.proof_invalidated'])(
      'records %s by an anonymous caller with purpose and source only',
      (action) => {
        const entry = { action, actor: { kind: 'anonymous' }, objectId: uuidv7(), after: proof };
        expect(sanitizeAuditEntry(entry)).toMatchObject({
          objectType: 'customer_proof',
          after: proof,
        });
        rejection({ ...entry, after: { ...proof, purpose: 'login' } });
        rejection({ ...entry, after: { ...proof, source: 'sms' } });
        rejection({ ...entry, after: { ...proof, code: '123456' } });
        rejection({ ...entry, actor: customer() });
        rejection({ ...entry, actor: user() });
      },
    );
    it('records portal.registered by the customer with closed enums and flags only', () => {
      const actor = customer();
      const after = {
        via: 'phone',
        source: 'remote',
        phoneAdded: false,
        uidAdded: true,
        globalIdAdded: true,
      };
      const entry = { action: 'portal.registered', actor, objectId: uuidv7(), after };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_account', after });
      for (const via of ['phone', 'zalo_uid', 'global_id', 'counter', 'created'])
        expect(sanitizeAuditEntry({ ...entry, after: { ...after, via } }).action).toBe(
          'portal.registered',
        );
      rejection({ ...entry, actor: { kind: 'anonymous' } });
      rejection({ ...entry, actor: user() });
      rejection({ ...entry, objectId: undefined });
      rejection({ ...entry, after: { ...after, via: 'sms' } });
      rejection({ ...entry, after: { ...after, source: 'sms' } });
      rejection({ ...entry, after: { ...after, phone: SENTINELS.phone } });
    });
    it('records portal.register_conflict by an anonymous caller with a closed reason', () => {
      const after = { reason: 'owners_differ', source: 'counter' };
      const entry = {
        action: 'portal.register_conflict',
        actor: { kind: 'anonymous' },
        objectId: uuidv7(),
        after,
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_proof', after });
      for (const reason of ['owners_differ', 'uid_other', 'global_id_other'])
        expect(sanitizeAuditEntry({ ...entry, after: { ...after, reason } }).action).toBe(
          'portal.register_conflict',
        );
      rejection({ ...entry, actor: customer() });
      rejection({ ...entry, actor: user() });
      rejection({ ...entry, after: { ...after, reason: 'x' } });
      rejection({ ...entry, after: { ...after, phone: SENTINELS.phone } });
    });
    it('lets a customer revoke sessions only to reset their own password', () => {
      const entry = {
        action: 'portal.sessions_revoked',
        actor: customer(),
        objectId: uuidv7(),
        after: { reason: 'password_reset', count: 2 },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_account' });
      for (const reason of ['merged', 'tenant_cutoff', 'staff'])
        rejection({ ...entry, after: { reason, count: 1 } });
      rejection({ ...entry, after: { count: 1 } });
      rejection({ ...entry, after: { reason: 'logout', count: 1 } });
    });
    it('records portal.code_issued by a staff user with purpose, counter source and customer id', () => {
      const customerId = uuidv7();
      const after = { purpose: 'register', source: 'counter', customerId, origin: 'customer' };
      const entry = {
        action: 'portal.code_issued',
        actor: user(),
        objectId: uuidv7(),
        after,
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'customer_proof',
        actor: entry.actor,
        after,
      });
      expect(sanitizeAuditEntry({ ...entry, after: { ...after, purpose: 'reset' } }).action).toBe(
        'portal.code_issued',
      );
      rejection({ ...entry, actor: customer() });
      rejection({ ...entry, actor: { kind: 'anonymous' } });
      rejection({ ...entry, actor: { kind: 'system' } });
      rejection({ ...entry, after: { ...after, extra: true } });
      rejection({ ...entry, after: { ...after, source: 'remote' } });
      rejection({ ...entry, after: { ...after, phone: SENTINELS.phone } });
      rejection({ ...entry, after: { purpose: 'register', source: 'counter' } });
      rejection({ ...entry, after: { purpose: 'register', source: 'counter', customerId } });
      rejection({ ...entry, objectId: undefined });
    });
    it('requires the chat and confirming user when portal.code_issued comes from a conversation', () => {
      const customerId = uuidv7();
      const base = { purpose: 'register', source: 'counter', customerId, origin: 'conversation' };
      const entry = {
        action: 'portal.code_issued',
        actor: user(),
        objectId: uuidv7(),
        after: { ...base, conversationId: uuidv7(), confirmedBy: uuidv7() },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_proof' });
      rejection({ ...entry, after: base });
      rejection({ ...entry, after: { ...base, conversationId: uuidv7() } });
      rejection({ ...entry, after: { ...base, confirmedBy: uuidv7() } });
    });
    it('records portal.code_revealed by a staff user with the customer id only', () => {
      const after = { customerId: uuidv7() };
      const entry = { action: 'portal.code_revealed', actor: user(), objectId: uuidv7(), after };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_proof', after });
      rejection({ ...entry, after: { ...after, code: '123456' } });
      // portal.code_revealed must name the customer whose code was revealed (audit contract; contradicts() rule).
      rejection({ ...entry, after: {} });
      rejection({ ...entry, actor: customer() });
      rejection({ ...entry, actor: { kind: 'anonymous' } });
      rejection({ ...entry, objectId: undefined });
    });
    it('records portal.code_delivered with origin and delivery state', () => {
      const entry = {
        action: 'portal.code_delivered',
        actor: user(),
        objectId: uuidv7(),
        after: { origin: 'conversation', delivery: 'sent' },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_proof' });
      for (const delivery of ['not_sent', 'unknown'])
        expect(sanitizeAuditEntry({ ...entry, after: { ...entry.after, delivery } }).action).toBe(
          'portal.code_delivered',
        );
      rejection({ ...entry, after: { origin: 'conversation', delivery: 'queued' } });
      rejection({ ...entry, after: { origin: 'customer', delivery: 'sent' } });
      rejection({ ...entry, actor: customer() });
    });
    it.each([
      ['user', 'staff'],
      ['system', 'merged'],
      ['system', 'tenant_cutoff'],
    ])('lets a %s actor revoke sessions for %s, never for a password reset', (kind, reason) => {
      const actor = kind === 'user' ? user() : { kind: 'system' as const };
      const entry = {
        action: 'portal.sessions_revoked',
        actor,
        objectId: uuidv7(),
        after: { reason, count: 1 },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ actor: { kind } });
      rejection({ ...entry, after: { reason: 'password_reset', count: 1 } });
    });
  });

  it.each(['customer', 'user'] as const)(
    'accepts clinical views by %s and preserves the actor',
    (kind) => {
      const actor = { kind, id: uuidv7() };
      const objectId = kind === 'customer' ? actor.id : uuidv7();
      expect(
        sanitizeAuditEntry({ action: 'customer.clinical_viewed', actor, objectId }),
      ).toMatchObject({ actor, objectId, objectType: 'customer' });
    },
  );

  it.each([
    ['another customer', { kind: 'customer', id: uuidv7() }],
    ['missing id', { kind: 'customer' }],
    ['empty id', { kind: 'customer', id: '' }],
    ['non-uuid id', { kind: 'customer', id: 'customer-1' }],
  ])('rejects a customer clinical view with %s', (_name, actor) => {
    rejection({ action: 'customer.clinical_viewed', actor, objectId: uuidv7() });
  });

  it.each([
    'customer.phone_viewed',
    'role.updated',
    'auth.login_succeeded',
    'customer.consent_changed',
  ])('rejects a customer actor on %s even when the object id matches', (action) => {
    const id = uuidv7();
    rejection({ action, actor: { kind: 'customer', id }, objectId: id });
  });

  it('records pending issue resolutions with a user, issue id and outcome only', () => {
    for (const outcome of ['retried', 'dismissed']) {
      const pendingIssueId = uuidv7();
      const entry = {
        action: 'inventory.pending_issue_resolved',
        actor: user(),
        objectId: pendingIssueId,
        after: { pendingIssueId, outcome },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'stock_pending_issue',
        after: entry.after,
      });
      rejection({ ...entry, actor: { kind: 'system' } });
      rejection({ ...entry, after: { ...entry.after, outcome: 'open' } });
      rejection({ ...entry, after: { ...entry.after, reason: SENTINELS.message } });
    }
  });

  it('records auto-deduction ids and counts only, with a system actor', () => {
    const appointmentId = uuidv7();
    const entry = {
      action: 'inventory.auto_deducted',
      actor: { kind: 'system' },
      objectId: appointmentId,
      after: {
        appointmentId,
        documentId: null,
        reasonCode: 'no_default_warehouse',
        lineCount: 2,
        deductedCount: 0,
        pendingCount: 2,
      },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      actor: { kind: 'system', id: null },
      objectType: 'appointment',
      after: entry.after,
    });
    rejection({ ...entry, actor: user() });
    rejection({ ...entry, after: { ...entry.after, reasonCode: 'other' } });
    rejection({ ...entry, after: { ...entry.after, lineCount: -1 } });
    rejection({ ...entry, after: { ...entry.after, note: SENTINELS.clinical } });
  });

  it('records purchase order changes with an action only', () => {
    for (const action of ['create', 'update', 'approve', 'cancel', 'close']) {
      const entry = {
        action: 'inventory.purchase_order_changed',
        actor: user(),
        objectId: uuidv7(),
        after: { action },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'purchase_order',
        after: { action },
      });
      rejection({ ...entry, after: { action, note: SENTINELS.message } });
      rejection({ ...entry, after: { action, supplierId: uuidv7() } });
      rejection({ ...entry, actor: { kind: 'system' } });
    }
  });
  it('records purchase receipts with ids, a count and a receiving status only', () => {
    for (const status of ['partially_received', 'completed']) {
      const after = { purchaseOrderId: uuidv7(), documentId: uuidv7(), lineCount: 2, status };
      const entry = {
        action: 'inventory.purchase_order_received',
        actor: user(),
        objectId: after.purchaseOrderId,
        after,
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'purchase_order', after });
      rejection({ ...entry, after: { ...after, status: 'draft' } });
      rejection({ ...entry, after: { ...after, lineCount: -1 } });
      rejection({ ...entry, after: { ...after, documentId: 'bad' } });
      rejection({ ...entry, after: { ...after, note: SENTINELS.message } });
    }
  });
  it('records stock document reversal with the original and new document ids only', () => {
    const documentId = uuidv7();
    const reversalId = uuidv7();
    const entry = {
      action: 'inventory.document_reversed',
      actor: user(),
      objectId: documentId,
      after: { documentId, reversalId },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      objectType: 'stock_document',
      objectId: documentId,
      after: entry.after,
    });
    rejection({ ...entry, after: { ...entry.after, note: SENTINELS.message } });
    rejection({ ...entry, after: { documentId, reversalId: 'bad' } });
  });

  it('records a posted stock document using ids and counts only', () => {
    const documentId = uuidv7();
    const warehouseId = uuidv7();
    const after = {
      documentId,
      kind: 'receipt',
      source: 'manual',
      lineCount: 2,
      warehouseIds: [warehouseId],
    };
    expect(
      sanitizeAuditEntry({
        action: 'inventory.document_posted',
        actor: user(),
        objectId: documentId,
        after,
      }),
    ).toMatchObject({
      objectType: 'stock_document',
      objectId: documentId,
      after,
    });
    rejection({
      action: 'inventory.document_posted',
      actor: user(),
      objectId: documentId,
      after: { ...after, note: SENTINELS.message },
    });
    rejection({
      action: 'inventory.document_posted',
      actor: user(),
      objectId: documentId,
      after: { ...after, source: 'auto_deduct' },
    });
  });

  it('records a service material norm replacement by service id and line count only', () => {
    const serviceId = uuidv7();
    const entry = {
      action: 'inventory.norms_replaced',
      actor: user(),
      objectId: serviceId,
      after: { serviceId, lineCount: 0 },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      objectType: 'service_material_norm_set',
      objectId: serviceId,
      after: entry.after,
    });
    rejection({ ...entry, after: { ...entry.after, lineCount: -1 } });
    rejection({ ...entry, after: { ...entry.after, products: ['private'] } });
  });

  it('records minimum level changes with warehouse id and count only', () => {
    const warehouseId = uuidv7();
    const entry = {
      action: 'inventory.min_levels_changed',
      actor: user(),
      objectId: warehouseId,
      after: { warehouseId, count: 2 },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      objectType: 'warehouse',
      objectId: warehouseId,
      after: entry.after,
    });
    rejection({ ...entry, after: { ...entry.after, name: SENTINELS.message } });
    rejection({ ...entry, after: { ...entry.after, count: -1 } });
    rejection({ ...entry, after: { ...entry.after, warehouseId: 'bad' } });
    rejection({ ...entry, actor: { kind: 'system' } });
  });

  it('records inventory settings changes as distinct field codes only', () => {
    const entry = {
      action: 'inventory.settings_changed',
      actor: user(),
      objectId: uuidv7(),
      after: { fields: ['autoDeductEnabled', 'expiryAlertDays', 'requireSecondApprover'] },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      objectType: 'inventory_settings',
      after: entry.after,
    });
    for (const fields of [
      [],
      ['autoDeductEnabled', 'autoDeductEnabled'],
      ['autoDeductEnabledAt'],
      [SENTINELS.phone],
    ])
      rejection({ ...entry, after: { fields } });
    rejection({ ...entry, after: { ...entry.after, expiryAlertDays: 30 } });
    rejection({ ...entry, actor: { kind: 'system' } });
    rejection({ ...entry, objectId: undefined });
  });

  it.each(['create', 'update', 'archive', 'restore', 'set_default'])(
    'records warehouse %s with branch ids only',
    (action) => {
      for (const branchId of [null, uuidv7()]) {
        const entry = {
          action: 'inventory.warehouse_changed',
          actor: user(),
          objectId: uuidv7(),
          after: { action, branchId },
        };
        expect(sanitizeAuditEntry(entry)).toMatchObject({
          objectType: 'warehouse',
          after: entry.after,
        });
        rejection({ ...entry, after: { ...entry.after, name: SENTINELS.message } });
        rejection({ ...entry, after: { ...entry.after, branchId: 'bad' } });
        rejection({ ...entry, actor: { kind: 'system' } });
      }
    },
  );

  it.each(['create', 'update', 'archive', 'restore'])(
    'records supplier %s with column codes only',
    (action) => {
      const entry = {
        action: 'inventory.supplier_changed',
        actor: user(),
        objectId: uuidv7(),
        after: {
          action,
          fields: ['name', 'contact_name', 'phone_e164', 'email', 'note', 'status'],
        },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'supplier',
        after: entry.after,
      });
      for (const fields of [[], ['name', 'name'], ['contactName'], [SENTINELS.phone]])
        rejection({ ...entry, after: { action, fields } });
      for (const field of ['name', 'contactName', 'phoneE164', 'email', 'note'])
        rejection({ ...entry, after: { ...entry.after, [field]: SENTINELS.phone } });
      rejection({ ...entry, actor: { kind: 'system' } });
    },
  );

  it('records product actions with distinct column codes only', () => {
    const entry = {
      action: 'inventory.product_changed',
      actor: user(),
      objectId: uuidv7(),
      after: {
        action: 'create',
        fields: [
          'code',
          'name',
          'category',
          'kind',
          'base_unit',
          'units',
          'status',
          'sale_price_vnd',
        ],
      },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'product', after: entry.after });
    for (const fields of [
      [],
      ['name', 'name'],
      ['unknown'],
      [SENTINELS.message],
      ['sale_price_vnd', 'sale_price_vnd'],
    ])
      rejection({ ...entry, after: { action: 'update', fields } });
    rejection({
      ...entry,
      after: { action: 'update', fields: [...entry.after.fields, 'code'] },
    });
    rejection({ ...entry, after: { ...entry.after, name: SENTINELS.message } });
    rejection({ ...entry, actor: { kind: 'system' } });
  });

  it('records product price changes with before and after VND amounts only', () => {
    for (const after of [
      { fromVnd: null, toVnd: 5 },
      { fromVnd: 5, toVnd: null },
    ]) {
      const entry = {
        action: 'inventory.product_price_changed',
        actor: user(),
        objectId: uuidv7(),
        after,
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'product',
        after,
      });
    }
    const entry = {
      action: 'inventory.product_price_changed',
      actor: user(),
      objectId: uuidv7(),
      after: { fromVnd: 5, toVnd: 10 },
    };
    for (const after of [
      { fromVnd: 5 },
      { toVnd: 10 },
      { fromVnd: -1, toVnd: 10 },
      { fromVnd: 5, toVnd: -1 },
      { fromVnd: '5', toVnd: 10 },
      { fromVnd: 5, toVnd: '10' },
      { fromVnd: 5, toVnd: 10, name: SENTINELS.message },
    ])
      rejection({ ...entry, after });
    rejection({ ...entry, actor: { kind: 'system' } });
  });

  it('accepts only ids and codes for appointment.overlap_override (S18-02b)', () => {
    const after = {
      route: 'create',
      reasonCode: 'customer_request',
      conflictAppointmentIds: [uuidv7()],
    };
    const entry = {
      action: 'appointment.overlap_override',
      actor: user(),
      objectId: uuidv7(),
      after,
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'appointment', after });
    rejection({ ...entry, after: { ...after, route: 'x' } });
    rejection({ ...entry, after: { ...after, reasonCode: SENTINELS.message } });
    rejection({ ...entry, after: { ...after, customerName: 'Private customer' } });
    rejection({
      ...entry,
      after: { ...after, conflictAppointmentIds: Array.from({ length: 201 }, () => uuidv7()) },
    });
    rejection({ ...entry, after: { ...after, conflictAppointmentIds: ['not-a-uuid'] } });
    rejection({ ...entry, actor: { kind: 'system' } });
  });

  it('accepts only finish and the package line id for appointment.walk_in_created (S30-02a)', () => {
    const entry = {
      action: 'appointment.walk_in_created',
      actor: user(),
      objectId: uuidv7(),
      after: { finish: 'start' },
    };
    for (const after of [
      { finish: 'start' },
      { finish: 'complete', customerPackageItemId: uuidv7() },
    ])
      expect(sanitizeAuditEntry({ ...entry, after })).toMatchObject({
        objectType: 'appointment',
        after,
      });
    rejection({ ...entry, after: { finish: 'cancel' } });
    rejection({ ...entry, after: { finish: 'start', source: 'walk_in' } });
    rejection({ ...entry, after: { finish: 'start', internalNote: SENTINELS.message } });
    rejection({ ...entry, after: { finish: 'start', customerPackageItemId: 'not-a-uuid' } });
    rejection({ ...entry, actor: { kind: 'system' } });
  });

  it('appointment.created no longer takes the walk_in source (S30-02a)', () => {
    const entry = { action: 'appointment.created', actor: user(), objectId: uuidv7() };
    expect(sanitizeAuditEntry({ ...entry, after: { source: 'staff' } }).after).toEqual({
      source: 'staff',
    });
    rejection({ ...entry, after: { source: 'walk_in' } });
  });

  it.each(['appointment_reminder.queued', 'appointment_reminder.skipped'] as const)(
    'accepts only system actors and allowlisted fields for %s',
    (action) => {
      const after = {
        kind: 'reminder_2h',
        reminderId: uuidv7(),
        ...(action === 'appointment_reminder.skipped' ? { reasonCode: 'kind_disabled' } : {}),
      };
      const entry = { action, actor: { kind: 'system' }, objectId: uuidv7(), after };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'appointment', after });
      rejection({ action, actor: entry.actor, after });
      rejection({ ...entry, after: { ...after, text: SENTINELS.message } });
      rejection({ ...entry, actor: user() });
      if (action === 'appointment_reminder.skipped') {
        rejection({ ...entry, after: { ...after, reasonCode: SENTINELS.message } });
      }
    },
  );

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

  it('keeps the login OTP from/to as closed enums and rejects anything else', () => {
    const actor = user();
    const after = { settingKeys: ['login_otp'], login_otp_from: 'on', login_otp_to: 'off' };
    expect(
      sanitizeAuditEntry({ action: 'tenant.settings_changed', actor, objectId: actor.id, after })
        .after,
    ).toEqual(after);
    expect(() =>
      sanitizeAuditEntry({
        action: 'tenant.settings_changed',
        actor,
        objectId: actor.id,
        after: { login_otp_to: 'totp' },
      }),
    ).toThrow();
  });

  it('keeps the consent text version label (S3-12b) and rejects free text', () => {
    const actor = user();
    const entry = sanitizeAuditEntry({
      action: 'tenant.settings_changed',
      actor,
      objectId: actor.id,
      before: { consentTextVersion: 'v1' },
      after: { settingKeys: ['consent_text_version'], consentTextVersion: 'v2' },
    });
    expect(entry.before).toEqual({ consentTextVersion: 'v1' });
    expect(entry.after).toEqual({
      settingKeys: ['consent_text_version'],
      consentTextVersion: 'v2',
    });
    for (const value of ['free text', '', 'a'.repeat(41), SENTINELS.clinical]) {
      rejection({
        action: 'tenant.settings_changed',
        actor,
        objectId: actor.id,
        after: { consentTextVersion: value },
      });
    }
  });

  it('uses a language-neutral code as the CHANGED marker (the UI translates it)', () => {
    expect(AUDIT_CHANGED).toBe('changed');
  });

  it('stores a CHANGED field only as the fixed marker, never revealing a Sensitive', () => {
    const boxes = SENTINEL_VALUES.map((value) => new Sensitive(value));
    const entry = sanitizeAuditEntry({
      action: 'campaign.config_changed',
      actor: user(),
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
    const text = JSON.stringify(entry); // JSON-safe: no Sensitive survives
    for (const sentinel of SENTINEL_VALUES) expect(text).not.toContain(sentinel);
  });

  it('rejects a plain value in a CHANGED field instead of storing or masking plaintext', () => {
    for (const value of [
      ...SENTINEL_VALUES,
      'Sale cấp 2',
      '',
      'changed ',
      'CHANGED',
      'đã thay đổi',
    ]) {
      rejection({
        action: 'role.updated',
        actor: user(),
        objectId: uuidv7(),
        after: { name: value },
      });
    }
  });

  it.each(['campaign.created', 'campaign.config_changed'])(
    '%s accepts continuous field markers without adding an audit action',
    (action) => {
      const fields = { trigger: AUDIT_CHANGED, steps: AUDIT_CHANGED, endsAt: AUDIT_CHANGED };
      const entry = sanitizeAuditEntry({
        action,
        actor: user(),
        objectId: uuidv7(),
        before: fields,
        after: fields,
      });
      expect(entry).toMatchObject({
        action,
        objectType: 'campaign',
        before: fields,
        after: fields,
      });
    },
  );

  it.each(['trigger', 'steps', 'endsAt'])(
    'rejects raw continuous %s values on both audit sides',
    (field) => {
      const raw = [
        ...SENTINEL_VALUES,
        { type: 'appointment_completed', serviceIds: [uuidv7()], delayMinutes: 60 },
        { tiers: ['vip'], phones: [SENTINELS.phone] },
        [{ delayDays: 0, template: SENTINELS.message }],
        '2030-02-01T02:00:00Z',
        null,
        60,
        'changed ',
        'CHANGED',
        new Sensitive(SENTINELS.message),
      ];
      for (const action of ['campaign.created', 'campaign.config_changed']) {
        for (const side of ['before', 'after']) {
          for (const value of raw) {
            rejection({ action, actor: user(), objectId: uuidv7(), [side]: { [field]: value } });
          }
        }
      }
    },
  );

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
    [
      'open value in the login OTP field',
      { action: 'tenant.settings_changed', after: { login_otp_to: SENTINELS.token } },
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
    [
      'grant without scope',
      { action: 'role.updated', after: { permissions: [{ permission: 'chat.view' }] } },
    ],
    [
      'unknown permission',
      {
        action: 'role.updated',
        after: { permissions: [{ permission: 'chat.fly', scope: 'all' }] },
      },
    ],
    [
      'grant as a string (old form)',
      { action: 'role.updated', after: { permissions: ['chat.view:own'] } },
    ],
    [
      'zca as channel type',
      { action: 'channel.connected', after: { channelType: 'zca', branchId: uuidv7() } },
    ],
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
    ['non-uuid object id', { action: 'role.updated', objectId: SENTINELS.phone }],
  ])('rejects %s', (_case, fields) => {
    rejection({ actor: user(), objectId: uuidv7(), ...fields });
  });

  it.each([
    ['user without id', { kind: 'user' }],
    ['unknown actor kind', { kind: 'admin', id: uuidv7() }],
    ['actor with a name', { kind: 'user', id: uuidv7(), name: SENTINELS.phone }],
  ])('rejects an actor: %s', (_case, actor) => {
    rejection({ action: 'auth.login_succeeded', actor, objectId: uuidv7() });
  });

  it('stores the shared channel kind (zalo_personal), not a library name', () => {
    const after = { branchId: uuidv7(), channelType: 'zalo_personal' };
    const entry = sanitizeAuditEntry({
      action: 'channel.connected',
      actor: user(),
      objectId: uuidv7(),
      after,
    });
    expect(entry.after).toEqual(after);
  });

  it('stores permission grants in the shared { permission, scope } form', () => {
    const permissions = [{ permission: 'chat.view', scope: 'branch' }];
    const entry = sanitizeAuditEntry({
      action: 'role.created',
      actor: user(),
      objectId: uuidv7(),
      after: { permissions },
    });
    expect(entry.after).toEqual({ permissions });
  });

  it('role.updated keeps closed change flags and grant lists, and rejects a name value', () => {
    const grant = { permission: 'chat.view', scope: 'branch' } as const;
    const entry = sanitizeAuditEntry({
      action: 'role.updated',
      actor: user(),
      objectId: uuidv7(),
      before: { grantsScopeChanged: [{ permission: 'chat.view', scope: 'all' }] },
      after: {
        nameChanged: false,
        grantsChanged: true,
        grantsAdded: [grant],
        grantsRemoved: [],
        grantsScopeChanged: [grant],
      },
    });
    expect(entry.after).toEqual({
      nameChanged: false,
      grantsChanged: true,
      grantsAdded: [grant],
      grantsRemoved: [],
      grantsScopeChanged: [grant],
    });
    for (const after of [
      { nameChanged: 'Sale cấp 2' },
      { grantsAdded: [{ permission: 'x.y', scope: 'all' }] },
    ]) {
      rejection({ action: 'role.updated', actor: user(), objectId: uuidv7(), after });
    }
  });

  it('role.created accepts basedOnRoleId (uuid only) and rejects other extra fields', () => {
    const base = { action: 'role.created', actor: user(), objectId: uuidv7() } as const;
    const basedOnRoleId = uuidv7();
    expect(
      sanitizeAuditEntry({ ...base, after: { permissions: [], basedOnRoleId } }).after,
    ).toEqual({
      permissions: [],
      basedOnRoleId,
    });
    expect(() =>
      sanitizeAuditEntry({ ...base, after: { permissions: [], basedOnRoleId: 'Sale' } }),
    ).toThrow();
  });

  it('records snapshots with a permission/scope pair the catalogue no longer accepts', () => {
    // History must stay writable after a §3.7 change: only names and the four scopes are checked.
    const before = { permissions: [{ permission: 'chat.view', scope: 'own' }] };
    const after = { permissions: [{ permission: 'tenant.settings', scope: 'branch' }] };
    const entry = sanitizeAuditEntry({
      action: 'role.updated',
      actor: user(),
      objectId: uuidv7(),
      before,
      after,
    });
    expect(entry.before).toEqual(before);
    expect(entry.after).toEqual(after);
    rejection({
      action: 'role.updated',
      actor: user(),
      objectId: uuidv7(),
      before: { permissions: [{ permission: 'chat.view', scope: 'tenant' }] },
    });
  });

  describe('portal booking audit (S12-01b)', () => {
    const customer = () => ({ kind: 'customer' as const, id: uuidv7() });
    const requested = (actor: unknown, after: unknown = { source: 'customer_app' }) => ({
      action: 'appointment.requested',
      actor,
      objectId: uuidv7(),
      after,
    });

    it('records appointment.requested by a customer with source customer_app only', () => {
      expect(sanitizeAuditEntry(requested(customer()))).toMatchObject({
        objectType: 'appointment',
        actor: { kind: 'customer' },
        after: { source: 'customer_app' },
      });
    });

    it.each([
      ['user', user()],
      ['anonymous', { kind: 'anonymous' }],
      ['system', { kind: 'system' }],
    ])('rejects appointment.requested by a %s actor', (_name, actor) => {
      rejection(requested(actor));
    });

    it.each([
      ['staff source', { source: 'staff' }],
      ['no source', {}],
      ['an extra key', { source: 'customer_app', customerName: 'Private customer' }],
    ])('rejects appointment.requested with %s', (_name, after) => {
      rejection(requested(customer(), after));
    });

    it('lets a customer confirm only a proposal (proposed -> confirmed)', () => {
      const changed = (from: string, to: string) => ({
        action: 'appointment.status_changed',
        actor: customer(),
        objectId: uuidv7(),
        after: { from, to },
      });
      expect(sanitizeAuditEntry(changed('proposed', 'confirmed')).after).toEqual({
        from: 'proposed',
        to: 'confirmed',
      });
      rejection(changed('pending', 'confirmed'));
      rejection(changed('proposed', 'cancelled'));
    });

    it.each(['appointment.created', 'appointment.updated'])(
      'still refuses %s by a customer',
      (action) => {
        rejection({
          action,
          actor: customer(),
          objectId: uuidv7(),
          after:
            action === 'appointment.created'
              ? { source: 'booking_link' }
              : { fieldCodes: ['starts_at'] },
        });
      },
    );
  });

  it('requires the object id of every action that targets an object', () => {
    const optional = ['auth.login_failed'];
    for (const action of AUDIT_ACTION_NAMES.filter((a) => !optional.includes(a))) {
      const anonymous =
        action === 'portal.login_failed' ||
        action === 'portal.proof_consumed' ||
        action === 'portal.proof_invalidated' ||
        action === 'portal.register_conflict';
      // S13-04a: the portal clinical-view consent is recorded by the customer on themselves.
      const customerConsent =
        action === 'customer.consent_granted' || action === 'customer.consent_withdrawn';
      const customerActorId = uuidv7();
      const actor = anonymous
        ? { kind: 'anonymous' as const }
        : customerConsent
          ? { kind: 'customer' as const, id: customerActorId }
          : action === 'appointment.requested'
            ? { kind: 'customer' as const, id: uuidv7() }
            : action === 'campaign.stopped' ||
                action === 'inventory.auto_deducted' ||
                action === 'customer.package_auto_used' ||
                action === 'customer.package_expired' ||
                action.startsWith('appointment_reminder.')
              ? { kind: 'system' as const }
              : action === 'user.password_set'
                ? { kind: 'anonymous' }
                : action.startsWith('portal.') &&
                    action !== 'portal.settings_changed' &&
                    action !== 'portal.code_issued' &&
                    action !== 'portal.code_revealed' &&
                    action !== 'portal.code_delivered'
                  ? { kind: 'customer' as const, id: uuidv7() }
                  : user();
      // A revocation always names its reason (which fixes the actor kind).
      const extra =
        action === 'auth.session_revoked'
          ? { after: { reason: 'self' } }
          : customerConsent
            ? {
                after: {
                  consentId: uuidv7(),
                  kind: 'portal_clinical_view',
                  method: 'customer_app',
                  textVersion: 'v1',
                },
              }
            : action === 'appointment.requested'
              ? { after: { source: 'customer_app' } }
              : action === 'portal.login_failed'
                ? { after: { reason: 'locked' } }
                : action === 'portal.proof_consumed' || action === 'portal.proof_invalidated'
                  ? { after: { purpose: 'register', source: 'remote' } }
                  : action === 'portal.register_conflict'
                    ? { after: { reason: 'uid_other', source: 'remote' } }
                    : action === 'portal.push_subscription_changed'
                      ? { after: { action: 'registered' } }
                      : action === 'portal.registered'
                        ? {
                            after: {
                              via: 'created',
                              source: 'remote',
                              phoneAdded: true,
                              uidAdded: true,
                              globalIdAdded: false,
                            },
                          }
                        : action === 'portal.sessions_revoked'
                          ? { after: { reason: 'password_reset', count: 1 } }
                          : action === 'portal.code_issued'
                            ? {
                                after: {
                                  purpose: 'register',
                                  source: 'counter',
                                  customerId: uuidv7(),
                                  origin: 'customer',
                                },
                              }
                            : action === 'portal.code_revealed'
                              ? { after: { customerId: uuidv7() } }
                              : action === 'portal.code_delivered'
                                ? { after: { origin: 'conversation', delivery: 'sent' } }
                                : action.startsWith('user_role.')
                                  ? { after: { branchId: null } } // the location key is required
                                  : action === 'customer.identity_changed'
                                    ? {
                                        after: {
                                          action: 'added',
                                          kind: 'phone',
                                          identityId: uuidv7(),
                                        },
                                      }
                                    : action === 'inventory.auto_deducted'
                                      ? {
                                          after: {
                                            appointmentId: uuidv7(),
                                            documentId: null,
                                            reasonCode: null,
                                            lineCount: 0,
                                            deductedCount: 0,
                                            pendingCount: 0,
                                          },
                                        }
                                      : {};
      rejection({ action, actor, ...extra });
      const objectId = customerConsent ? customerActorId : uuidv7();
      expect(sanitizeAuditEntry({ action, actor, objectId, ...extra }).action).toBe(action);
    }
    const failed = { action: 'auth.login_failed', actor: { kind: 'anonymous' } };
    expect(sanitizeAuditEntry(failed).objectId).toBeNull();
  });

  it.each([
    ['role.updated', { kind: 'system' }],
    ['role.created', { kind: 'gateway' }],
    ['customer.clinical_viewed', { kind: 'system' }],
    ['customer.exported', { kind: 'anonymous' }],
    ['conversation.deleted', { kind: 'gateway', id: uuidv7() }],
    ['channel.removed', { kind: 'gateway' }],
    ['campaign.stopped', { kind: 'gateway' }],
    ['auth.login_succeeded', { kind: 'anonymous' }],
    ['auth.login_failed', { kind: 'user', id: uuidv7() }],
    ['auth.login_failed', { kind: 'anonymous', id: uuidv7() }],
    ['auth.login_failed', { kind: 'anonymous', username: SENTINELS.phone }],
  ])('rejects %s by actor %j', (action, actor) => {
    rejection({ action, actor, objectId: uuidv7() });
  });

  it('lets the system stop a campaign and an anonymous caller fail a login', () => {
    const stopped = sanitizeAuditEntry({
      action: 'campaign.stopped',
      actor: { kind: 'system' },
      objectId: uuidv7(),
      after: { reason: 'error_rate' },
    });
    expect(stopped.actor).toEqual({ kind: 'system', id: null });
    const failed = sanitizeAuditEntry({
      action: 'auth.login_failed',
      actor: { kind: 'anonymous' },
      after: { method: 'password', reason: 'unknown_user' },
    });
    expect(failed.actor).toEqual({ kind: 'anonymous', id: null });
  });

  it('keeps a failed login consistent: unknown_user never names a user id', () => {
    const failed = (reason: string, objectId?: string) => ({
      action: 'auth.login_failed',
      actor: { kind: 'anonymous' },
      ...(objectId ? { objectId } : {}),
      after: { method: 'password', reason },
    });
    expect(
      sanitizeAuditEntry({
        action: 'auth.login_failed',
        actor: { kind: 'anonymous' },
        objectId: uuidv7(),
        after: { method: 'password_otp', reason: 'otp_failed' },
      }).objectId,
    ).not.toBeNull();
    rejection(failed('unknown_user', uuidv7()));
    rejection(failed('malformed_identifier', uuidv7()));
    expect(sanitizeAuditEntry(failed('unknown_user')).objectId).toBeNull();
    expect(sanitizeAuditEntry(failed('malformed_identifier')).objectId).toBeNull();
    for (const reason of ['invalid_credentials', 'locked', 'disabled']) {
      const objectId = uuidv7();
      expect(sanitizeAuditEntry(failed(reason, objectId)).objectId).toBe(objectId);
      expect(sanitizeAuditEntry(failed(reason)).objectId).toBeNull(); // optional (owner decision 2(a), 21/10)
    }
  });
});

describe('session and lockout events (S1-07d)', () => {
  const session = uuidv7();
  const owner = uuidv7();

  it('records login, logout, revocation and lockout clearing with ids and closed codes only', () => {
    const entries = [
      {
        action: 'auth.login_succeeded',
        actor: { kind: 'user', id: owner },
        objectId: owner,
        after: { method: 'password', identifierKind: 'phone', sessionId: session },
      },
      {
        action: 'auth.login_failed',
        actor: { kind: 'anonymous' },
        objectId: owner,
        after: { method: 'password', identifierKind: 'email', reason: 'invited' },
      },
      {
        action: 'auth.logout',
        actor: { kind: 'user', id: owner },
        objectId: session,
        after: { userId: owner },
      },
      {
        action: 'auth.session_revoked',
        actor: { kind: 'system' },
        objectId: session,
        after: { userId: owner, reason: 'refresh_reuse' },
      },
      {
        action: 'auth.session_revoked',
        actor: { kind: 'user', id: owner },
        objectId: session,
        after: { userId: owner, reason: 'self' },
      },
      {
        action: 'auth.lockout_cleared',
        actor: { kind: 'system' },
        objectId: owner,
        after: { lockoutLevel: 2 },
      },
    ];
    for (const entry of entries) expect(sanitizeAuditEntry(entry).after).toEqual(entry.after);
    expect(sanitizeAuditEntry(entries[3]).objectType).toBe('session');
  });

  it.each([
    ['the typed identifier', { identifier: SENTINELS.phone }],
    ['a phone', { phone: SENTINELS.phone }],
    ['a password', { password: SENTINELS.password }],
    ['a refresh token', { refreshToken: SENTINELS.token }],
    ['a free identifier kind', { identifierKind: 'username' }],
    ['an unknown reason', { reason: 'brute_force' }],
  ])('a failed login cannot carry %s', (_name, extra) => {
    rejection({
      action: 'auth.login_failed',
      actor: { kind: 'anonymous' },
      after: { method: 'password', reason: 'invalid_credentials', ...extra },
    });
  });

  it('refuses unknown revoke reasons, anonymous revocations and tokens in session events', () => {
    const revoked = (actor: unknown, after: unknown) => ({
      action: 'auth.session_revoked',
      actor,
      objectId: session,
      after,
    });
    rejection(revoked({ kind: 'system' }, { userId: owner, reason: 'expired' }));
    rejection(revoked({ kind: 'anonymous' }, { userId: owner, reason: 'refresh_reuse' }));
    rejection(revoked({ kind: 'system' }, { userId: owner, tokenHash: 'ab'.repeat(32) }));
    rejection({ action: 'auth.logout', actor: { kind: 'system' }, objectId: session });
    rejection({ action: 'auth.logout', actor: { kind: 'user', id: owner } }); // no session
    rejection({
      action: 'auth.lockout_cleared',
      actor: { kind: 'system' },
      objectId: owner,
      after: { lockoutLevel: 21 },
    });
    rejection({ action: 'auth.lockout_cleared', actor: { kind: 'anonymous' }, objectId: owner });
  });

  it('a manager unlock is a user-made lockout_cleared, an expired lock a system-made one', () => {
    for (const actor of [{ kind: 'system' }, { kind: 'user', id: uuidv7() }])
      expect(
        sanitizeAuditEntry({ action: 'auth.lockout_cleared', actor, objectId: owner }).actor.kind,
      ).toBe(actor.kind);
  });

  it('ties every revoke reason to its actor kind and requires a reason', () => {
    const revoked = (actor: unknown, reason?: string) => ({
      action: 'auth.session_revoked',
      actor,
      objectId: session,
      after: reason === undefined ? { userId: owner } : { userId: owner, reason },
    });
    const byUser = { kind: 'user', id: owner };
    const bySystem = { kind: 'system' };
    for (const reason of ['self', 'manager', 'user_disabled']) {
      expect(sanitizeAuditEntry(revoked(byUser, reason)).actor.kind).toBe('user');
      rejection(revoked(bySystem, reason));
    }
    for (const reason of ['refresh_reuse', 'password_changed', 'tenant_suspended']) {
      expect(sanitizeAuditEntry(revoked(bySystem, reason)).actor.kind).toBe('system');
      rejection(revoked(byUser, reason));
    }
    rejection(revoked(byUser));
    rejection(revoked(bySystem));
    rejection({ action: 'auth.session_revoked', actor: byUser, objectId: session });
  });

  it('a malformed identifier names neither a user nor an identifier kind', () => {
    const failed = (extra: object) => ({
      action: 'auth.login_failed',
      actor: { kind: 'anonymous' },
      ...extra,
    });
    const after = { method: 'password', reason: 'malformed_identifier' };
    expect(sanitizeAuditEntry(failed({ after })).after).toEqual(after);
    rejection(failed({ after: { ...after, identifierKind: 'phone' } }));
    rejection(failed({ after, objectId: owner }));
  });
});

it('accepts use_shifts in the branch booking settings audit', () => {
  const after = { fieldCodes: ['use_shifts'], closuresAdded: 0, closuresRemoved: 0 };
  expect(
    sanitizeAuditEntry({
      action: 'branch.booking_settings_changed',
      actor: user(),
      objectId: uuidv7(),
      after,
    }).after,
  ).toEqual(after);
});

describe('customer order audit actions (S19-03a)', () => {
  it('records ids, counts and total only, rejecting reason and system actors', () => {
    const customerId = uuidv7();
    const branchId = uuidv7();
    const totalVnd = 20 * 2_147_483_647;
    const cases = [
      {
        action: 'customer.order_created' as const,
        after: { customerId, branchId, itemCount: 20, totalVnd },
      },
      {
        action: 'customer.order_cancelled' as const,
        after: { status: 'cancelled', customerId, itemCount: 20, totalVnd },
      },
    ];
    for (const { action, after } of cases) {
      const entry = { action, actor: user(), objectId: uuidv7(), after };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'customer_order',
        after,
      });
      rejection({ ...entry, after: { ...after, reason: 'Goi 0912345678' } });
      rejection({ ...entry, actor: { kind: 'system' } });
      rejection({ ...entry, after: { ...after, totalVnd: -1 } });
      rejection({ ...entry, after: { ...after, itemCount: -1 } });
    }
    rejection({
      action: 'customer.order_cancelled',
      actor: user(),
      objectId: uuidv7(),
      after: { status: 'refunded', customerId, itemCount: 1, totalVnd: 0 },
    });
  });
});

describe('customer order return audit action (S33-03c)', () => {
  const line = (over: Record<string, unknown> = {}) => ({
    orderItemId: uuidv7(),
    quantity: 1,
    valueVnd: 120_000,
    handling: 'restock',
    grantId: uuidv7(),
    ...over,
  });
  const entryOf = (after: Record<string, unknown>) => ({
    action: 'customer.order_returned' as const,
    actor: user(),
    objectId: uuidv7(),
    after,
  });
  const base = () => ({
    customerId: uuidv7(),
    branchId: uuidv7(),
    totalValueVnd: 120_000,
    stockDocumentId: uuidv7(),
    lines: [line(), line({ valueVnd: 0, handling: null, grantId: null })],
  });

  it('records ids, quantities, VND and the handling', () => {
    const after = base();
    expect(sanitizeAuditEntry(entryOf(after))).toMatchObject({
      objectType: 'customer_order',
      after,
    });
    const withoutStock = {
      customerId: after.customerId,
      branchId: after.branchId,
      totalValueVnd: after.totalValueVnd,
      lines: after.lines,
    };
    expect(sanitizeAuditEntry(entryOf(withoutStock))).toMatchObject({ after: withoutStock });
    const full = { ...after, lines: Array.from({ length: ORDER_RETURN_LINES_MAX }, () => line()) };
    expect(sanitizeAuditEntry(entryOf(full))).toMatchObject({ after: full });
  });

  it('rejects a reason, a cost, a system actor and values out of range', () => {
    const after = base();
    rejection(entryOf({ ...after, reason: 'Goi 0912345678' }));
    rejection(entryOf({ ...after, totalValueVnd: -1 }));
    rejection(entryOf({ ...after, lines: [] }));
    rejection(
      entryOf({
        ...after,
        lines: Array.from({ length: ORDER_RETURN_LINES_MAX + 1 }, () => line()),
      }),
    );
    for (const over of [
      { reason: 'x' },
      { costTotalVnd: 1 },
      { quantity: 0 },
      { valueVnd: -1 },
      { handling: 'resell' },
      { grantId: 'nope' },
    ])
      rejection(entryOf({ ...after, lines: [line(over)] }));
    rejection({ ...entryOf(after), actor: { kind: 'system' } });
  });
});

describe('sale ledger audit fields (S25-03b)', () => {
  it('accepts the stock document and warehouse ids on an order, never cost or reason', () => {
    const entry = {
      action: 'customer.order_created' as const,
      actor: user(),
      objectId: uuidv7(),
      after: {
        customerId: uuidv7(),
        branchId: uuidv7(),
        itemCount: 2,
        totalVnd: 100000,
        stockDocumentId: uuidv7(),
        warehouseId: uuidv7(),
      },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ after: entry.after });
    rejection({ ...entry, after: { ...entry.after, cost: 5000 } });
    rejection({ ...entry, after: { ...entry.after, reason: 'x' } });
    rejection({ ...entry, after: { ...entry.after, stockDocumentId: 'nope' } });
  });

  it('accepts the reversal document id on a cancelled order', () => {
    const after = {
      status: 'cancelled',
      customerId: uuidv7(),
      itemCount: 1,
      totalVnd: 0,
      reversalDocumentId: uuidv7(),
    };
    const entry = {
      action: 'customer.order_cancelled' as const,
      actor: user(),
      objectId: uuidv7(),
      after,
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ after });
    rejection({ ...entry, after: { ...after, reversalDocumentId: 'nope' } });
  });

  it('accepts the balance release amounts on a cancelled order, never a negative one (S32-02c)', () => {
    const after = {
      status: 'cancelled',
      customerId: uuidv7(),
      itemCount: 1,
      totalVnd: 8_000_000,
      creditReleasedVnd: 2_000_000,
      grantReturnedVnd: 6_000_000,
      grantLostVnd: 0,
    };
    const entry = {
      action: 'customer.order_cancelled' as const,
      actor: user(),
      objectId: uuidv7(),
      after,
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ after });
    for (const key of ['creditReleasedVnd', 'grantReturnedVnd', 'grantLostVnd']) {
      rejection({ ...entry, after: { ...after, [key]: -1 } });
      rejection({ ...entry, after: { ...after, [key]: 1.5 } });
    }
  });

  it('accepts customerOrderId on a sale_issue document and rejects a non-uuid', () => {
    const after = {
      documentId: uuidv7(),
      kind: 'sale_issue',
      source: 'manual',
      lineCount: 1,
      warehouseIds: [uuidv7()],
      customerOrderId: uuidv7(),
    };
    const entry = {
      action: 'inventory.document_posted' as const,
      actor: user(),
      objectId: after.documentId,
      after,
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ after });
    rejection({ ...entry, after: { ...after, customerOrderId: 'nope' } });
  });
});

describe('customer package audit actions (S13-01a)', () => {
  it('records ids, counts and codes only, rejecting reason, title and the wrong actor', () => {
    const customerId = uuidv7();
    const itemId = uuidv7();
    const usageId = uuidv7();
    const system = { kind: 'system' as const };
    const cases = [
      {
        action: 'customer.package_created' as const,
        actor: user(),
        other: system,
        after: { customerId, branchId: null, itemCount: 2, totalSessions: 10 },
      },
      {
        // S25-07: created from a catalogue template; the id only.
        action: 'customer.package_created' as const,
        actor: user(),
        other: system,
        after: {
          customerId,
          branchId: null,
          itemCount: 2,
          totalSessions: 10,
          catalogPackageId: uuidv7(),
        },
      },
      {
        action: 'customer.package_updated' as const,
        actor: user(),
        other: system,
        after: { customerId, fields: ['title', 'items'] },
      },
      {
        action: 'customer.package_cancelled' as const,
        actor: user(),
        other: system,
        after: { customerId },
      },
      {
        action: 'customer.package_adjusted' as const,
        actor: user(),
        other: system,
        after: { customerId, itemId, usageId, kind: 'manual_use', reversesUsageId: null },
      },
      ...[uuidv7(), null].flatMap((grantId) => [
        {
          // S33-01b: no grant when the sessions were worth 0.
          action: 'customer.package_converted' as const,
          actor: user(),
          other: system,
          after: {
            customerId,
            branchId: uuidv7(),
            itemId,
            usageId,
            sessions: 3,
            valuePerSessionVnd: grantId === null ? 0 : 200_000,
            amountVnd: grantId === null ? 0 : 600_000,
            grantId,
          },
        },
        {
          action: 'customer.package_conversion_reversed' as const,
          actor: user(),
          other: system,
          after: { customerId, itemId, usageId, reversesUsageId: uuidv7(), sessions: 3, grantId },
        },
      ]),
      {
        action: 'customer.package_auto_used' as const,
        actor: system,
        other: user(),
        after: { appointmentId: uuidv7(), customerId, itemId, usageId, completed: true },
      },
      {
        // S31-04: the daily job only.
        action: 'customer.package_expired' as const,
        actor: system,
        other: user(),
        after: { customerId, itemCount: 2, expiredSessions: 3 },
      },
    ];
    for (const { action, actor, other, after } of cases) {
      const entry = { action, actor, objectId: uuidv7(), after };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_package', after });
      rejection({ ...entry, after: { ...after, reason: 'Goi 0912345678' } });
      rejection({ ...entry, after: { ...after, title: 'Goi 10 buoi' } });
      rejection({ ...entry, actor: other });
    }
    rejection({
      action: 'customer.package_created',
      actor: user(),
      objectId: uuidv7(),
      after: {
        customerId,
        branchId: null,
        itemCount: 1,
        totalSessions: 1,
        catalogPackageId: 'nope',
      },
    });
    for (const fields of [[], ['title', 'title'], ['cancel_reason']]) {
      rejection({
        action: 'customer.package_updated',
        actor: user(),
        objectId: uuidv7(),
        after: { customerId, fields },
      });
    }
  });
});

describe('service package catalogue audit actions (S13-08a)', () => {
  it('records codes and counts only, rejecting a name, a key and the wrong actor', () => {
    const cases = [
      {
        action: 'booking.package_catalog_changed' as const,
        after: { action: 'updated', fieldCodes: ['name', 'items'] },
      },
      {
        action: 'booking.package_catalog_changed' as const,
        after: { action: 'image_changed', fieldCodes: ['image_key'] },
      },
      {
        action: 'booking.package_catalog_changed' as const,
        after: { action: 'updated', fieldCodes: ['valid_days'] },
      },
      {
        action: 'booking.package_catalog_imported' as const,
        after: { status: 'completed', created: 2, updated: 1, invalid: 0 },
      },
    ];
    for (const { action, after } of cases) {
      const entry = { action, actor: user(), objectId: uuidv7(), after };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType:
          action === 'booking.package_catalog_changed'
            ? 'service_package'
            : 'service_package_import',
        after,
      });
      rejection({ ...entry, after: { ...after, name: 'Goi 10 buoi' } });
      rejection({ ...entry, actor: { kind: 'system' } });
    }
    const changed = {
      action: 'booking.package_catalog_changed',
      actor: user(),
      objectId: uuidv7(),
    };
    for (const after of [
      { action: 'deleted', fieldCodes: ['name'] },
      { action: 'updated', fieldCodes: [] },
      { action: 'updated', fieldCodes: ['name', 'name'] },
      { action: 'updated', fieldCodes: ['price_vnd'] },
    ]) {
      rejection({ ...changed, after });
    }
    rejection({
      action: 'booking.package_catalog_imported',
      actor: user(),
      objectId: uuidv7(),
      after: { status: 'running', created: 0, updated: 0, invalid: 0 },
    });
  });
});

describe('voucher catalogue audit action (S32-04)', () => {
  const changed = {
    action: 'billing.voucher_catalog_changed' as const,
    actor: user(),
    objectId: uuidv7(),
  };

  it('records an action and column codes only', () => {
    const after = { action: 'updated', fieldCodes: ['name', 'sale_price_vnd', 'valid_days'] };
    expect(sanitizeAuditEntry({ ...changed, after })).toMatchObject({
      objectType: 'voucher',
      after,
    });
    for (const action of ['created', 'archived', 'restored']) {
      expect(
        sanitizeAuditEntry({ ...changed, after: { action, fieldCodes: ['status'] } }),
      ).toMatchObject({ after: { action } });
    }
  });

  it('rejects an unknown action or code, a duplicate, an empty list and a name or price key', () => {
    for (const after of [
      { action: 'deleted', fieldCodes: ['name'] },
      { action: 'updated', fieldCodes: [] },
      { action: 'updated', fieldCodes: ['name', 'name'] },
      { action: 'updated', fieldCodes: ['price_vnd'] },
      { action: 'updated', fieldCodes: ['name'], name: 'Voucher 1 trieu' },
      { action: 'updated', fieldCodes: ['name'], faceValueVnd: 1_000_000 },
      { action: 'updated', fieldCodes: ['name'], salePriceVnd: 900_000 },
    ]) {
      rejection({ ...changed, after });
    }
    rejection({
      ...changed,
      actor: { kind: 'system' },
      after: { action: 'created', fieldCodes: ['name'] },
    });
  });
});

describe('product catalog import audit action (S25-04b)', () => {
  it('records counts of a completed import only, rejecting names, running status and system actors', () => {
    const after = {
      status: 'completed',
      created: 2,
      updated: 1,
      invalid: 0,
      documents: 1,
      stockLines: 5,
    };
    const entry = {
      action: 'inventory.product_catalog_imported' as const,
      actor: user(),
      objectId: uuidv7(),
      after,
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'product_import', after });
    rejection({ ...entry, after: { ...after, name: 'Kem duong da' } });
    rejection({ ...entry, after: { ...after, status: 'running' } });
    rejection({ ...entry, actor: { kind: 'system' } });
  });
});

describe('customer payment audit actions (S19-04a)', () => {
  it('records ids, method and amount only, rejecting reason and system actors', () => {
    const customerId = uuidv7();
    const branchId = uuidv7();
    const cases = [
      {
        action: 'customer.payment_recorded' as const,
        after: { customerId, branchId, orderId: uuidv7(), amountVnd: 100_000, method: 'cash' },
      },
      {
        action: 'customer.payment_recorded' as const,
        after: { customerId, branchId, orderId: null, amountVnd: 1, method: 'transfer' },
      },
      {
        action: 'customer.payment_recorded' as const,
        after: {
          customerId,
          branchId,
          orderId: uuidv7(),
          amountVnd: 5_000_000,
          method: 'credit',
          allocations: [
            { grantId: uuidv7(), amountVnd: 4_000_000 },
            { grantId: null, amountVnd: 1_000_000 },
          ],
        },
      },
      {
        action: 'customer.payment_reversed' as const,
        after: {
          customerId,
          branchId,
          orderId: uuidv7(),
          amountVnd: MAX_PAYMENT_VND,
          method: 'card',
          reversesPaymentId: uuidv7(),
        },
      },
      {
        action: 'customer.payment_reversed' as const,
        after: {
          customerId,
          branchId,
          orderId: null,
          amountVnd: 1,
          method: 'cash',
          reversesPaymentId: uuidv7(),
        },
      },
    ];
    for (const { action, after } of cases) {
      const entry = { action, actor: user(), objectId: uuidv7(), after };
      expect(sanitizeAuditEntry(entry)).toMatchObject({
        objectType: 'customer_payment',
        after,
      });
      rejection({ ...entry, after: { ...after, reason: 'Goi 0912345678' } });
      rejection({ ...entry, actor: { kind: 'system' } });
      rejection({ ...entry, after: { ...after, amountVnd: 0 } });
    }
  });

  it('accepts credit allocations of ids and amounts only (S32-03)', () => {
    const after = {
      customerId: uuidv7(),
      branchId: uuidv7(),
      orderId: uuidv7(),
      amountVnd: 5,
      method: 'credit',
    };
    const entry = {
      action: 'customer.payment_recorded' as const,
      actor: user(),
      objectId: uuidv7(),
    };
    const slice = { grantId: uuidv7(), amountVnd: 5 };
    expect(
      sanitizeAuditEntry({ ...entry, after: { ...after, allocations: [slice] } }),
    ).toBeTruthy();
    for (const allocations of [
      [],
      [{ ...slice, amountVnd: 0 }],
      [{ ...slice, reason: 'Goi 0912345678' }],
      [{ ...slice, grantId: 'not-an-id' }],
    ])
      rejection({ ...entry, after: { ...after, allocations } });
  });

  it('accepts credit allocations spanning more than 200 grants (S32-03)', () => {
    const allocations = Array.from({ length: 201 }, () => ({
      grantId: uuidv7(),
      amountVnd: 1,
    }));
    expect(
      sanitizeAuditEntry({
        action: 'customer.payment_recorded',
        actor: user(),
        objectId: uuidv7(),
        after: {
          customerId: uuidv7(),
          branchId: uuidv7(),
          orderId: uuidv7(),
          amountVnd: allocations.length,
          method: 'credit',
          allocations,
        },
      }),
    ).toBeTruthy();
  });
});

describe('customer balance grant audit actions (S32-02d)', () => {
  it('records ids, VND, enums and the expiry day only', () => {
    const customerId = uuidv7();
    const branchId = uuidv7();
    const granted = [
      {
        customerId,
        branchId,
        amountVnd: 500_000,
        source: 'voucher',
        expiresOn: '2027-01-31',
        orderItemId: uuidv7(),
      },
      { customerId, branchId, amountVnd: 1, source: 'voucher', expiresOn: null },
    ];
    for (const after of granted) {
      const entry = {
        action: 'customer.balance_granted' as const,
        actor: user(),
        objectId: uuidv7(),
        after,
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_payment', after });
      rejection({ ...entry, after: { ...after, amountVnd: 0 } });
      rejection({ ...entry, after: { ...after, reason: 'Goi 0912345678' } });
      rejection({ ...entry, after: { ...after, expiresOn: '31/01/2027' } });
      rejection({ ...entry, actor: { kind: 'system' } });
      rejection({ action: entry.action, objectId: entry.objectId, after });
      rejection({ action: entry.action, actor: user(), after });
    }
  });

  it('accepts a user or system closer and rejects free text and a zero amount', () => {
    const after = {
      customerId: uuidv7(),
      grantId: uuidv7(),
      amountVnd: 200_000,
      closeReason: 'expired',
    };
    const entry = {
      action: 'customer.balance_grant_closed' as const,
      actor: user(),
      objectId: uuidv7(),
      after,
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'customer_payment', after });
    expect(
      sanitizeAuditEntry({
        ...entry,
        actor: { kind: 'system' },
        after: { ...after, closeReason: 'voided' },
      }),
    ).toMatchObject({ after: { closeReason: 'voided' } });
    rejection({ ...entry, after: { ...after, amountVnd: 0 } });
    rejection({ ...entry, after: { ...after, note: 'Goi 0912345678' } });
    rejection({ ...entry, after: { ...after, closeReason: 'other' } });
  });
});

describe('shift roster audit action (S5-05b)', () => {
  it.each(['set', 'clear', 'copy_week', 'repeat_weeks', 'swap', 'bulk_set', 'bulk_clear'])(
    'accepts %s with ids, counts and dates only',
    (mode) => {
      const entry = {
        action: 'shift.changed',
        actor: user(),
        objectId: uuidv7(),
        after: {
          mode,
          createdCount: 2,
          removedCount: 0,
          skippedCount: 1,
          affectedCount: 0,
          fromDate: '2026-11-23',
          toDate: '2026-12-07',
          userId: uuidv7(),
        },
      };
      expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'branch', after: entry.after });
      for (const extra of [
        { userNames: ['Private'] },
        { name: 'Private' },
        { reason: 'Private' },
        { createdCount: -1 },
        { fromDate: 'bad' },
        { mode: 'unknown' },
      ])
        rejection({ ...entry, after: { ...entry.after, ...extra } });
    },
  );
});

describe('shift swap audit actions (S5-06c)', () => {
  it('allows cancellation ids but rejects private reason and decision fields', () => {
    const entry = {
      action: 'shift_swap.cancelled',
      actor: user(),
      objectId: uuidv7(),
      after: { branchId: uuidv7(), userId: uuidv7() },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      objectType: 'shift_swap',
      after: entry.after,
    });
    for (const extra of [
      { reason: 'private' },
      { decisionReason: 'private' },
      { status: 'pending' },
    ])
      rejection({ ...entry, after: { ...entry.after, ...extra } });
  });

  it('stores only ids and the closed decision status', () => {
    const branchId = uuidv7();
    const userId = uuidv7();
    expect(
      sanitizeAuditEntry({
        action: 'shift_swap.requested',
        actor: user(),
        objectId: uuidv7(),
        after: { branchId, userId },
      }).after,
    ).toEqual({ branchId, userId });
    expect(
      sanitizeAuditEntry({
        action: 'shift_swap.decided',
        actor: user(),
        objectId: uuidv7(),
        after: { branchId, userId, status: 'approved' },
      }).after,
    ).toEqual({ branchId, userId, status: 'approved' });
    rejection({
      action: 'shift_swap.requested',
      actor: user(),
      objectId: uuidv7(),
      after: { branchId, userId, reason: 'private' },
    });
  });
});

describe('shift template audit action (S5-05a)', () => {
  it('keeps branch, changed fields and segment count, rejecting template names', () => {
    const entry = {
      action: 'shift_template.changed',
      actor: user(),
      objectId: uuidv7(),
      after: { branchId: uuidv7(), fieldCodes: ['name', 'status', 'segments'], segmentCount: 2 },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      objectType: 'shift_template',
      after: entry.after,
    });
    for (const extra of [
      { name: 'Sáng' },
      { fieldCodes: [] },
      { fieldCodes: ['name', 'name'] },
      { fieldCodes: ['reason'] },
      { segmentCount: -1 },
    ])
      rejection({ ...entry, after: { ...entry.after, ...extra } });
  });
});

describe('segment audit action (S6-07a)', () => {
  it('keeps change, branch and field codes, rejecting names and bad codes', () => {
    const entry = {
      action: 'segment.changed',
      actor: user(),
      objectId: uuidv7(),
      after: { change: 'updated', branchId: null, fieldCodes: ['name', 'tiers', 'status'] },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'segment', after: entry.after });
    for (const extra of [
      { name: 'VIP' },
      { fieldCodes: [] },
      { fieldCodes: ['name', 'name'] },
      { fieldCodes: ['phone'] },
      { change: 'deleted' },
    ])
      rejection({ ...entry, after: { ...entry.after, ...extra } });
  });

  // S18-06a: filter v2 adds three field codes; name + status + 14 filter codes = 16.
  it('accepts the v2 field codes and all 17 codes, rejecting an 18th and an id value', () => {
    const entry = {
      action: 'segment.changed',
      actor: user(),
      objectId: uuidv7(),
      after: { change: 'updated', branchId: null, fieldCodes: ['includeCustomerIds'] },
    };
    for (const code of ['includeCustomerIds', 'excludeCustomerIds', 'onlyIncluded', 'importId']) {
      const after = { ...entry.after, fieldCodes: [code] };
      expect(sanitizeAuditEntry({ ...entry, after })).toMatchObject({ after });
    }
    const all = [...SEGMENT_CHANGED_FIELDS];
    expect(all).toHaveLength(17);
    expect(
      sanitizeAuditEntry({ ...entry, after: { ...entry.after, fieldCodes: all } }),
    ).toMatchObject({
      after: { fieldCodes: all },
    });
    rejection({ ...entry, after: { ...entry.after, fieldCodes: [...all, 'extra'] } });
    rejection({ ...entry, after: { ...entry.after, fieldCodes: [uuidv7()] } });
  });
});

describe('request context (metadata: kept when well-formed, else dropped)', () => {
  const login = (context: unknown) =>
    sanitizeAuditEntry({
      action: 'auth.login_succeeded',
      actor: user(),
      objectId: uuidv7(),
      context,
    }).context;

  it('accepts every request id the API accepts, including a non-v4/v7 UUID', () => {
    for (const requestId of ['11111111-1111-1111-1111-111111111111', uuidv7()]) {
      expect(login({ requestId }).requestId).toBe(requestId);
    }
  });

  it('accepts a zone-scoped IPv6 address, storing it without the zone', () => {
    expect(login({ ip: 'fe80::1%eth0', device: 'tablet' })).toEqual({
      ip: 'fe80::1',
      device: 'tablet',
      requestId: null,
    });
    expect(login({ ip: '203.0.113.7' }).ip).toBe('203.0.113.7');
  });

  it('keeps the IPv4 source of an IPv4-mapped IPv6 address (dual-stack listener)', () => {
    expect(login({ ip: '::ffff:203.0.113.5' }).ip).toBe('203.0.113.5');
    expect(login({ ip: '::FFFF:10.0.0.1' }).ip).toBe('10.0.0.1');
    expect(login({ ip: '::ffff:999.0.0.1' }).ip).toBeNull();
    expect(login({ ip: '::ffff:203.0.113.5%eth0' }).ip).toBe('203.0.113.5');
  });

  it.each([
    ['token as IP', { ip: SENTINELS.token }],
    ['zone on an IPv4', { ip: '10.0.0.1%eth0' }],
    ['user-agent as device', { device: 'Mozilla/5.0' }],
    ['phone as request id', { requestId: SENTINELS.phone }],
    ['unknown header', { userAgent: 'Mozilla/5.0', cookie: SENTINELS.cookie }],
    ['a string', SENTINELS.message],
    ['a Sensitive', new Sensitive(SENTINELS.cookie)],
  ])('drops a malformed context (%s) instead of rejecting the audit', (_case, context) => {
    const kept = login(context);
    expect(kept).toEqual({ ip: null, device: null, requestId: null });
    for (const sentinel of SENTINEL_VALUES) expect(JSON.stringify(kept)).not.toContain(sentinel);
  });
});

describe('AuditEntry type (derived from the per-action schemas)', () => {
  it('rejects misspelt fields, wrong actors and missing object ids at compile time', () => {
    const id = uuidv7();
    const ok: AuditEntry[] = [
      {
        action: 'role.updated',
        actor: { kind: 'user', id },
        objectId: id,
        after: { name: AUDIT_CHANGED },
      },
      { action: 'auth.login_failed', actor: { kind: 'anonymous' }, after: { reason: 'locked' } },
    ];
    const bad: AuditEntry[] = [
      {
        action: 'role.updated',
        actor: { kind: 'user', id },
        objectId: id,
        // @ts-expect-error `permision` is not a field of role.updated
        after: { permision: [] },
      },
      // @ts-expect-error role.updated is performed by a user only
      { action: 'role.updated', actor: { kind: 'system' }, objectId: id },
      // @ts-expect-error customer.clinical_viewed needs the customer id
      { action: 'customer.clinical_viewed', actor: { kind: 'user', id } },
      // @ts-expect-error the old library name is not a channel kind
      {
        action: 'channel.connected',
        actor: { kind: 'user', id },
        objectId: id,
        after: { channelType: 'zca' },
      },
      // @ts-expect-error unknown action
      { action: 'role.renamed', actor: { kind: 'user', id }, objectId: id },
    ];
    expect(ok.map((e) => sanitizeAuditEntry(e).action)).toEqual([
      'role.updated',
      'auth.login_failed',
    ]);
    for (const entry of bad) rejection(entry);
  });

  it.each([null, undefined, 'role.updated', 42, [], new Sensitive(SENTINELS.cookie)])(
    'rejects a non-object entry (%#)',
    (entry) => {
      rejection(entry);
    },
  );
});

describe('credential link audit actions (S1-10a)', () => {
  const id = uuidv7();
  const leaks = { token: 'x', link: 'https://a/#x', digest: 'x', expiresAt: 'x', purpose: 'x' };

  it.each(['user.activation_link_created', 'user.password_reset_link_created'] as const)(
    '%s: a manager actor and the target user only, no secret field',
    (action) => {
      const ok = sanitizeAuditEntry({ action, actor: user(), objectId: id });
      expect(ok).toMatchObject({ objectType: 'user', objectId: id, before: null, after: null });
      for (const [key, value] of Object.entries(leaks)) {
        expect(() =>
          sanitizeAuditEntry({ action, actor: user(), objectId: id, after: { [key]: value } }),
        ).toThrow(AuditError);
      }
      expect(() => sanitizeAuditEntry({ action, actor: user() })).toThrow(AuditError);
      expect(() =>
        sanitizeAuditEntry({ action, actor: { kind: 'anonymous' }, objectId: id }),
      ).toThrow(AuditError);
    },
  );

  it('user.password_set: anonymous actor, resolved user id, only the changed marker', () => {
    const entry = {
      action: 'user.password_set',
      actor: { kind: 'anonymous' },
      objectId: id,
      after: { password: AUDIT_CHANGED, purpose: 'activation' },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({
      actor: { kind: 'anonymous', id: null },
      objectId: id,
      after: { password: AUDIT_CHANGED, purpose: 'activation' },
    });
    expect(
      sanitizeAuditEntry({
        ...entry,
        after: { password: new Sensitive('Secret-123!'), purpose: 'password_reset' },
      }),
    ).toMatchObject({
      after: { password: AUDIT_CHANGED, purpose: 'password_reset' },
    });
    for (const bad of [
      { ...entry, after: { password: 'Secret-123!', purpose: 'activation' } },
      { ...entry, after: { password: AUDIT_CHANGED, purpose: 'other' } },
      { ...entry, after: { ...leaks, password: AUDIT_CHANGED, purpose: 'activation' } },
      { ...entry, objectId: undefined },
      { ...entry, actor: user() },
      { ...entry, actor: { kind: 'anonymous', id } },
    ]) {
      expect(() => sanitizeAuditEntry(bad)).toThrow(AuditError);
    }
  });
});

// S3-06a; US-INB-09, US-INB-10: an assignee change stores ids and closed codes only.
describe('customer assignee audit actions (S3-06a)', () => {
  const fields = () => ({
    userId: uuidv7(),
    kind: 'sale' as const,
    mode: 'auto' as const,
    conversationId: uuidv7(),
  });

  it.each(['customer.assignee_added', 'customer.assignee_removed'] as const)(
    '%s keeps userId, kind, mode and conversationId on the customer',
    (action) => {
      const actor = user();
      const customerId = uuidv7();
      const values = fields();
      const side = action === 'customer.assignee_added' ? 'after' : 'before';
      expect(
        sanitizeAuditEntry({ action, actor, objectId: customerId, [side]: values }),
      ).toMatchObject({
        action,
        objectType: 'customer',
        actor,
        objectId: customerId,
        [side]: values,
      });
      for (const kind of ['technician', 'doctor'] as const) {
        const entry = { action, actor, objectId: customerId, [side]: { ...values, kind } };
        expect(sanitizeAuditEntry(entry)[side]).toMatchObject({ kind });
      }
      const manual = { action, actor, objectId: customerId, [side]: { ...values, mode: 'manual' } };
      expect(sanitizeAuditEntry(manual)[side]).toMatchObject({ mode: 'manual' });
    },
  );

  it.each([
    ['unknown kind', { kind: 'manager' }],
    ['unknown mode', { mode: 'claimed' }],
    ['non-uuid user', { userId: 'sale-1' }],
    ['non-uuid conversation', { conversationId: 'thr-1' }],
    ['a name', { name: 'Nguyen Thi A' }],
    ['a phone', { phone: SENTINELS.phone }],
    ['message text', { text: SENTINELS.message }],
  ])('rejects %s', (_name, extra) => {
    for (const action of ['customer.assignee_added', 'customer.assignee_removed']) {
      rejection({ action, actor: user(), objectId: uuidv7(), after: { ...fields(), ...extra } });
    }
  });

  it.each([
    [{ kind: 'system' }],
    [{ kind: 'system', id: uuidv7() }],
    [{ kind: 'anonymous' }],
    [{ kind: 'gateway', id: uuidv7() }],
  ])('rejects actor %j and a missing customer id', (actor) => {
    for (const action of ['customer.assignee_added', 'customer.assignee_removed']) {
      rejection({ action, actor, objectId: uuidv7(), after: fields() });
      rejection({ action, actor: user(), after: fields() });
    }
  });
});

describe('internal note audit action (S3-07a)', () => {
  const action = 'internal_note.deleted';
  it('keeps conversationId on the note, never the body', () => {
    const actor = user();
    const noteId = uuidv7();
    const conversationId = uuidv7();
    expect(AUDIT_ACTIONS[action].objectType).toBe('internal_note');
    expect(
      sanitizeAuditEntry({ action, actor, objectId: noteId, before: { conversationId } }),
    ).toMatchObject({ action, objectType: 'internal_note', actor, objectId: noteId });
  });
  it.each([
    ['the body', { body: SENTINELS.message }],
    ['a phone', { phone: SENTINELS.phone }],
    ['an author name', { authorName: 'Nguyen Thi A' }],
    ['a branch', { branchId: uuidv7() }],
    ['non-uuid conversation', { conversationId: 'thr-1' }],
  ])('rejects %s', (_name, extra) => {
    rejection({ action, actor: user(), objectId: uuidv7(), before: { ...extra } });
  });
  it('rejects a system actor and a missing note id', () => {
    const before = { conversationId: uuidv7() };
    rejection({ action, actor: { kind: 'system' }, objectId: uuidv7(), before });
    rejection({ action, actor: user(), before });
  });
});

describe('quick reply audit action (S3-08b)', () => {
  const action = 'quick_reply.changed';
  it.each([
    [{ action: 'created' as const, branchId: uuidv7() }],
    [{ action: 'updated' as const, branchId: uuidv7() }],
    [{ action: 'deleted' as const, branchId: null }],
  ])('keeps %j on the reply, never its title or body', (fields) => {
    const actor = user();
    const replyId = uuidv7();
    expect(AUDIT_ACTIONS[action].objectType).toBe('quick_reply');
    expect(sanitizeAuditEntry({ action, actor, objectId: replyId, after: fields })).toMatchObject({
      action,
      objectType: 'quick_reply',
      actor,
      objectId: replyId,
    });
  });
  it.each([
    ['the title', { title: 'Chao chi' }],
    ['the body', { body: SENTINELS.message }],
    ['an unknown action', { action: 'renamed' }],
    ['a non-uuid branch', { branchId: 'q1' }],
  ])('rejects %s', (_name, extra) => {
    const after = { action: 'created', branchId: null, ...extra };
    rejection({ action, actor: user(), objectId: uuidv7(), after });
  });
  it('rejects a system actor and a missing reply id', () => {
    const after = { action: 'deleted', branchId: null };
    rejection({ action, actor: { kind: 'system' }, objectId: uuidv7(), after });
    rejection({ action, actor: user(), after });
  });
});

describe('recalled message audit action (S3-09b)', () => {
  const action = 'message.recalled_viewed';
  it('keeps conversationId on the message, never its text, sender or file names', () => {
    const actor = user();
    const messageId = uuidv7();
    const conversationId = uuidv7();
    expect(AUDIT_ACTIONS[action].objectType).toBe('message');
    expect(
      sanitizeAuditEntry({ action, actor, objectId: messageId, after: { conversationId } }),
    ).toMatchObject({ action, objectType: 'message', actor, objectId: messageId });
  });
  it.each([
    ['the text', { text: SENTINELS.message }],
    ['a sender name', { senderName: 'Nguyen Thi A' }],
    ['a file name', { fileName: 'anh.jpg' }],
    ['a phone', { phone: SENTINELS.phone }],
    ['non-uuid conversation', { conversationId: 'thr-1' }],
  ])('rejects %s', (_name, extra) => {
    rejection({ action, actor: user(), objectId: uuidv7(), after: { ...extra } });
  });
  it('rejects a system actor and a missing message id', () => {
    const after = { conversationId: uuidv7() };
    rejection({ action, actor: { kind: 'system' }, objectId: uuidv7(), after });
    rejection({ action, actor: user(), after });
  });
});

describe('customer tag and field definition audit actions (S3-10c)', () => {
  const ACTIONS = ['created', 'updated', 'archived', 'restored'] as const;
  it.each(ACTIONS)('keeps only the code %s on a tag definition', (change) => {
    const actor = user();
    const tagId = uuidv7();
    expect(AUDIT_ACTIONS['customer_tag_def.changed'].objectType).toBe('customer_tag_def');
    expect(
      sanitizeAuditEntry({
        action: 'customer_tag_def.changed',
        actor,
        objectId: tagId,
        after: { action: change },
      }),
    ).toMatchObject({ objectType: 'customer_tag_def', objectId: tagId, after: { action: change } });
  });
  it.each(ACTIONS)('keeps action %s, key and type on a field definition', (change) => {
    const after = { action: change, key: 'skin_type', type: 'select' as const };
    expect(AUDIT_ACTIONS['customer_field_def.changed'].objectType).toBe('customer_field_def');
    expect(
      sanitizeAuditEntry({
        action: 'customer_field_def.changed',
        actor: user(),
        objectId: uuidv7(),
        after,
      }),
    ).toMatchObject({ objectType: 'customer_field_def', after });
  });
  it.each([
    ['a tag name', { name: 'VIP' }],
    ['a label', { label: 'Loai da' }],
    ['a value', { value: SENTINELS.phone }],
    ['options', { options: ['Dau'] }],
    ['an unknown action', { action: 'deleted' }],
  ])('tag definition rejects %s', (_name, extra) => {
    const after = { action: 'created', ...extra };
    rejection({ action: 'customer_tag_def.changed', actor: user(), objectId: uuidv7(), after });
  });
  it.each([
    ['a label', { label: 'Loai da' }],
    ['a name', { name: 'VIP' }],
    ['a value', { value: SENTINELS.clinical }],
    ['an unknown type', { type: 'phone' }],
    ['a key that is not a code', { key: 'Loai da' }],
  ])('field definition rejects %s', (_name, extra) => {
    const after = { action: 'created', key: 'skin_type', type: 'text', ...extra };
    rejection({ action: 'customer_field_def.changed', actor: user(), objectId: uuidv7(), after });
  });
  it.each(['customer.tag_added', 'customer.tag_removed'] as const)(
    '%s keeps the tag id on the customer, never a name or value',
    (action) => {
      const customerId = uuidv7();
      const tagId = uuidv7();
      expect(AUDIT_ACTIONS[action].objectType).toBe('customer');
      expect(
        sanitizeAuditEntry({ action, actor: user(), objectId: customerId, after: { tagId } }),
      ).toMatchObject({ action, objectType: 'customer', objectId: customerId, after: { tagId } });
      for (const extra of [{ name: 'VIP' }, { label: 'x' }, { value: SENTINELS.phone }])
        rejection({ action, actor: user(), objectId: customerId, after: { tagId, ...extra } });
      rejection({ action, actor: user(), objectId: customerId, after: { tagId: 'vip' } });
    },
  );
  it.each([
    ['customer_tag_def.changed', { action: 'created' }],
    ['customer_field_def.changed', { action: 'created', key: 'note', type: 'text' }],
    ['customer.tag_added', { tagId: uuidv7() }],
    ['customer.tag_removed', { tagId: uuidv7() }],
  ])('%s rejects a system actor and a missing object id', (action, after) => {
    rejection({ action, actor: { kind: 'system' }, objectId: uuidv7(), after });
    rejection({ action, actor: user(), after });
  });
});

// S3-10d: profile edit and manual creation store field names and fixed codes only.
describe('customer created and updated audit actions (S3-10d)', () => {
  const fields = [
    'full_name',
    'customer_code',
    'birth_date',
    'gender',
    'address',
    'tier',
    'stage',
    'custom_fields',
  ];
  it('customer.created keeps source and withPhone on the customer (S15-06: no branch)', () => {
    const customerId = uuidv7();
    const after = { source: 'manual' as const, withPhone: true };
    expect(AUDIT_ACTIONS['customer.created'].objectType).toBe('customer');
    expect(
      sanitizeAuditEntry({
        action: 'customer.created',
        actor: user(),
        objectId: customerId,
        after,
      }),
    ).toMatchObject({ objectType: 'customer', objectId: customerId, after });
    // A row written before S15-06 still carries primaryBranchId and stays valid.
    const older = { ...after, primaryBranchId: uuidv7() };
    expect(
      sanitizeAuditEntry({
        action: 'customer.created',
        actor: user(),
        objectId: customerId,
        after: older,
      }),
    ).toMatchObject({ objectType: 'customer', objectId: customerId, after: older });
    for (const extra of [
      { fullName: 'Nguyen Thi A' },
      { address: 'Ha Noi' },
      { phone: SENTINELS.phone },
      { source: 'zalo' },
      { primaryBranchId: 'b1' },
      { withPhone: 'yes' },
    ])
      rejection({
        action: 'customer.created',
        actor: user(),
        objectId: customerId,
        after: { ...after, ...extra },
      });
  });
  it('customer.updated keeps fields, customFieldKeys and tier/stage codes', () => {
    const customerId = uuidv7();
    const before = {
      fields,
      customFieldKeys: ['visits'],
      tier: 'new' as const,
      stage: 'consulting' as const,
    };
    const after = { ...before, tier: 'vip' as const, stage: 'booked' as const };
    expect(AUDIT_ACTIONS['customer.updated'].objectType).toBe('customer');
    expect(
      sanitizeAuditEntry({
        action: 'customer.updated',
        actor: user(),
        objectId: customerId,
        before,
        after,
      }),
    ).toMatchObject({ objectType: 'customer', before, after });
    const minimal = { fields: ['address'], customFieldKeys: [] };
    expect(
      sanitizeAuditEntry({
        action: 'customer.updated',
        actor: user(),
        objectId: customerId,
        after: minimal,
      }).after,
    ).toEqual(minimal);
  });
  it.each([
    ['a full name', { fullName: 'Nguyen Thi A' }],
    ['an address', { address: 'Ha Noi' }],
    ['a birth date', { birthDate: '1990-01-01' }],
    ['a custom value', { value: SENTINELS.phone }],
    ['custom values', { customFields: { visits: 3 } }],
    ['duplicate fields', { fields: ['tier', 'tier'] }],
    ['empty fields', { fields: [] }],
    ['an unknown column', { fields: ['display_name'] }],
    ['a phone column', { fields: ['phone'] }],
    ['a key that is not a code', { customFieldKeys: ['Bad Key'] }],
    ['duplicate keys', { customFieldKeys: ['visits', 'visits'] }],
    ['31 keys', { customFieldKeys: Array.from({ length: 31 }, (_, i) => `k${i}`) }],
    ['an unknown tier', { tier: 'gold' }],
    ['an unknown stage', { stage: 'lost' }],
  ])('customer.updated rejects %s', (_name, extra) => {
    const after = { fields: ['tier'], customFieldKeys: [], ...extra };
    rejection({ action: 'customer.updated', actor: user(), objectId: uuidv7(), after });
  });
  it('customer.assignee_added without conversationId is valid (S3-06 shape unchanged)', () => {
    const customerId = uuidv7();
    const after = { userId: uuidv7(), kind: 'sale' as const, mode: 'auto' as const };
    expect(
      sanitizeAuditEntry({
        action: 'customer.assignee_added',
        actor: user(),
        objectId: customerId,
        after,
      }).after,
    ).toEqual(after);
    const withConversation = { ...after, conversationId: uuidv7() };
    expect(
      sanitizeAuditEntry({
        action: 'customer.assignee_added',
        actor: user(),
        objectId: customerId,
        after: withConversation,
      }).after,
    ).toEqual(withConversation);
  });
  it.each([
    ['customer.created', { source: 'manual', withPhone: false }],
    ['customer.updated', { fields: ['tier'], customFieldKeys: [] }],
  ])('%s rejects a system actor and a missing object id', (action, after) => {
    rejection({ action, actor: { kind: 'system' }, objectId: uuidv7(), after });
    rejection({ action, actor: user(), after });
  });
});

describe('customer.identity_changed (S3-11b)', () => {
  const entry = (after: unknown) => ({
    action: 'customer.identity_changed',
    actor: user(),
    objectId: uuidv7(),
    after,
  });
  it.each(['added', 'changed', 'removed'])('accepts %s ids and codes', (action) => {
    const after = {
      action,
      kind: 'phone',
      identityId: uuidv7(),
      ...(action === 'changed' ? { previousIdentityId: uuidv7() } : {}),
    };
    expect(sanitizeAuditEntry(entry(after)).after).toEqual(after);
  });
  it.each([
    { phone: SENTINELS.phone },
    { value: SENTINELS.phone },
    { kind: 'zalo_uid' },
    { action: 'unknown' },
    { action: 'added', previousIdentityId: uuidv7() },
    { action: 'changed' },
  ])('rejects forbidden or inconsistent fields %j', (extra) => {
    rejection(entry({ action: 'added', kind: 'phone', identityId: uuidv7(), ...extra }));
  });
});

describe('customer.merged (S3-11e)', () => {
  const entry = (after: unknown, actor: unknown = user()) => ({
    action: 'customer.merged',
    actor,
    objectId: uuidv7(),
    after,
  });
  it('keeps the kept customer as object, the merged customer and the merge record ids', () => {
    const after = { mergedCustomerId: uuidv7(), mergeId: uuidv7() };
    const sanitized = sanitizeAuditEntry(entry(after));
    expect(AUDIT_ACTIONS['customer.merged'].objectType).toBe('customer');
    expect(sanitized).toMatchObject({ objectType: 'customer', after });
  });
  it.each([
    { fullName: 'Nguyen Thi A' },
    { displayName: 'Hong Zalo' },
    { phone: SENTINELS.phone },
    { zaloUid: 'zuid-synthetic' },
    { keptCustomerId: uuidv7() },
    { moved: { identities: 1 } },
    { mergedCustomerId: 'not-a-uuid' },
    { mergeId: SENTINELS.phone },
  ])('rejects names, phones and unknown fields %j', (extra) => {
    rejection(entry({ mergedCustomerId: uuidv7(), mergeId: uuidv7(), ...extra }));
  });
  it('is written by a user or, for a clean provisional profile (S15-14b), by the system', () => {
    const after = { mergedCustomerId: uuidv7(), mergeId: uuidv7() };
    expect(sanitizeAuditEntry(entry(after, { kind: 'system' }))).toMatchObject({
      actor: { kind: 'system', id: null },
      after,
    });
    for (const actor of [
      { kind: 'anonymous' },
      { kind: 'gateway' },
      { kind: 'customer', id: uuidv7() },
    ])
      rejection(entry(after, actor));
  });
});

describe('consent and clinical events (S3-12c)', () => {
  const entry = (action: string, after: unknown, actor: unknown = user()) => ({
    action,
    actor,
    objectId: uuidv7(),
    after,
  });
  const consent = () => ({
    consentId: uuidv7(),
    kind: 'clinical_data',
    status: 'granted',
    method: 'staff_attested',
    textVersion: 'v2026.11',
    branchId: uuidv7(),
  });
  const profile = (fields: unknown) => ({
    section: 'profile',
    action: 'updated',
    itemId: uuidv7(),
    fields,
  });
  it.each([
    ['customer.consent_changed', consent()],
    ['customer.consent_changed', { ...consent(), status: 'withdrawn', method: 'paper' }],
    ['customer.clinical_changed', profile(['skin_condition', 'allergies', 'contraindications'])],
    ['customer.clinical_changed', { section: 'note', action: 'created', itemId: uuidv7() }],
    ['customer.clinical_changed', { section: 'photo', action: 'deleted', itemId: uuidv7() }],
    ['customer.clinical_viewed', { sections: ['profile', 'notes'], itemIds: [uuidv7()] }],
    ['customer.clinical_viewed', { sections: ['photo'] }],
  ])('%s keeps ids and codes %j', (action, after) => {
    const sanitized = sanitizeAuditEntry(entry(action, after));
    expect(sanitized).toMatchObject({ objectType: 'customer', after });
  });
  it.each([
    ['customer.consent_changed', { ...consent(), textVersion: 'free text' }],
    ['customer.consent_changed', { ...consent(), textVersion: SENTINELS.clinical }],
    ['customer.consent_changed', { ...consent(), kind: 'marketing' }],
    ['customer.consent_changed', { ...consent(), status: 'revoked' }],
    ['customer.consent_changed', { ...consent(), method: 'phone_call' }],
    ['customer.consent_changed', { ...consent(), branchId: 'Branch B' }],
    ['customer.consent_changed', { ...consent(), body: SENTINELS.clinical }],
    ['customer.clinical_changed', { section: 'skin', action: 'updated', itemId: uuidv7() }],
    ['customer.clinical_changed', { section: 'note', action: 'viewed', itemId: uuidv7() }],
    ['customer.clinical_changed', { section: 'note', action: 'created', itemId: 'n1' }],
    ['customer.clinical_changed', profile([])],
    ['customer.clinical_changed', profile(['allergies', 'allergies'])],
    ['customer.clinical_changed', profile(['skin'])],
    ['customer.clinical_changed', profile(['allergies', SENTINELS.clinical])],
    [
      'customer.clinical_changed',
      { section: 'note', action: 'created', itemId: uuidv7(), body: SENTINELS.clinical },
    ],
    ['customer.clinical_viewed', { sections: ['notes'], itemIds: ['not-a-uuid'] }],
    ['customer.clinical_viewed', { sections: ['notes'], itemIds: [SENTINELS.clinical] }],
    ['customer.clinical_viewed', { sections: ['notes'], body: SENTINELS.clinical }],
  ])('%s rejects %j', (action, after) => {
    rejection(entry(action, after));
  });
  it('caps itemIds at 200', () => {
    const itemIds = Array.from({ length: 201 }, () => uuidv7());
    rejection(entry('customer.clinical_viewed', { sections: ['notes'], itemIds }));
  });
  it.each(['customer.consent_changed', 'customer.clinical_changed'])(
    '%s is written by a user, on a customer',
    (action) => {
      for (const actor of [{ kind: 'system' }, { kind: 'anonymous' }, { kind: 'gateway' }])
        rejection(entry(action, {}, actor));
      rejection({ action, actor: user(), after: {} });
    },
  );
});

describe('customer clinical metrics and visibility audit actions (S13-03a)', () => {
  const appointmentId = uuidv7();
  const metricsId = uuidv7();
  const itemId = uuidv7();
  const metrics = { appointmentId, metricsId, action: 'created' };
  const visibility = { itemKind: 'photo', itemId, from: 'internal', to: 'customer' };
  const entry = (action: string, after: unknown, actor: unknown = user()) => ({
    action,
    actor,
    objectId: uuidv7(),
    after,
  });
  it.each([
    ['customer.clinical_metrics_saved', metrics],
    ['customer.clinical_metrics_saved', { ...metrics, action: 'updated' }],
    ['customer.clinical_metrics_saved', { appointmentId, action: 'created' }], // keys are optional in every audit action; only unknown keys and wrong types are refused
    ['customer.clinical_visibility_changed', visibility],
    [
      'customer.clinical_visibility_changed',
      { ...visibility, itemKind: 'note', to: 'internal', from: 'customer' },
    ],
  ])('%s keeps ids and codes %j', (action, after) => {
    expect(sanitizeAuditEntry(entry(action, after))).toMatchObject({
      objectType: 'customer',
      after,
    });
  });
  it.each([
    ['customer.clinical_metrics_saved', { ...metrics, action: 'deleted' }],
    ['customer.clinical_metrics_saved', { ...metrics, skinScore: 80 }],
    ['customer.clinical_metrics_saved', { ...metrics, appointmentId: 'a1' }],
    ['customer.clinical_metrics_saved', { ...metrics, metricsId: 'm1' }],
    ['customer.clinical_visibility_changed', { ...visibility, itemKind: 'profile' }],
    ['customer.clinical_visibility_changed', { ...visibility, to: 'public' }],
    ['customer.clinical_visibility_changed', { ...visibility, itemId: 'p1' }],
    ['customer.clinical_visibility_changed', { ...visibility, body: SENTINELS.clinical }],
  ])('%s rejects %j', (action, after) => {
    rejection(entry(action, after));
  });
  it.each(['customer.clinical_metrics_saved', 'customer.clinical_visibility_changed'])(
    '%s is written by a user, on a customer',
    (action) => {
      const after = action === 'customer.clinical_metrics_saved' ? metrics : visibility;
      for (const actor of [
        { kind: 'system' },
        { kind: 'anonymous' },
        { kind: 'gateway' },
        { kind: 'customer', id: uuidv7() },
      ])
        rejection(entry(action, after, actor));
      rejection({ action, actor: user(), after });
    },
  );
});

describe('opt-out event (S6-06a)', () => {
  const entry = (after: unknown, actor: unknown) => ({
    action: 'customer.opt_out_changed',
    actor,
    objectId: uuidv7(),
    after,
  });
  const keyword = { action: 'opted_out', source: 'customer_keyword', reasonCode: 'keyword' };
  const staff = { action: 'opted_in', source: 'staff', reasonCode: 'entered_by_mistake' };
  it('keeps ids and codes', () => {
    expect(sanitizeAuditEntry(entry(keyword, { kind: 'system' }))).toMatchObject({
      after: keyword,
    });
    expect(sanitizeAuditEntry(entry(staff, user()))).toMatchObject({ after: staff });
  });
  it.each([
    [{ ...staff, reasonCode: 'free text' }, user()],
    [{ ...staff, body: 'dung' }, user()],
    [{ ...staff, source: 'staff' }, { kind: 'anonymous' }],
  ])('rejects %j', (after, actor) => {
    rejection(entry(after, actor));
  });
});

describe('portal consent audit actions (S13-04a)', () => {
  const after = () => ({
    consentId: uuidv7(),
    kind: 'portal_clinical_view',
    method: 'customer_app',
    textVersion: 'system-v1',
  });
  const entry = (action: string, id = uuidv7()) => ({
    action,
    actor: { kind: 'customer' as const, id },
    objectId: id,
    after: after(),
  });

  it.each(['customer.consent_granted', 'customer.consent_withdrawn'])(
    "accepts the customer's own object on %s",
    (action) => {
      const e = entry(action);
      expect(sanitizeAuditEntry(e)).toMatchObject({ objectType: 'customer', after: e.after });
    },
  );

  it.each(['customer.consent_granted', 'customer.consent_withdrawn'])(
    'rejects another object, other actors, other values and extra keys on %s',
    (action) => {
      const e = entry(action);
      rejection({ ...e, objectId: uuidv7() });
      for (const actor of [user(), { kind: 'system' }, { kind: 'anonymous' }])
        rejection({ ...e, actor });
      rejection({ ...e, after: { ...e.after, kind: 'clinical_data' } });
      rejection({ ...e, after: { ...e.after, method: 'staff_attested' } });
      rejection({ ...e, after: { ...e.after, textVersion: 'free text' } });
      rejection({ ...e, after: { ...e.after, status: 'granted' } });
    },
  );
});

describe('catalog image audit fields (S28-02a)', () => {
  const key = `tenants/${uuidv7()}/portal/${uuidv7()}.png`;
  const PRODUCT_FIELDS = [
    'code',
    'name',
    'category',
    'kind',
    'base_unit',
    'units',
    'status',
    'sale_price_vnd',
    'image_key',
  ];

  it('records an image change of a service as the column code only', () => {
    const entry = {
      action: 'service.changed',
      actor: user(),
      objectId: uuidv7(),
      after: { action: 'updated', fieldCodes: ['image_key'], branchId: uuidv7() },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'service', after: entry.after });
    rejection({ ...entry, after: { ...entry.after, fieldCodes: ['image_key', 'image_key'] } });
    for (const extra of [{ imageKey: key }, { imageUrl: key }, { key }])
      rejection({ ...entry, after: { ...entry.after, ...extra } });
  });

  it('records an image change of a product, and all nine columns together', () => {
    const entry = {
      action: 'inventory.product_changed',
      actor: user(),
      objectId: uuidv7(),
      after: { action: 'update', fields: ['image_key'] },
    };
    expect(sanitizeAuditEntry(entry)).toMatchObject({ objectType: 'product', after: entry.after });
    const all = { ...entry, after: { action: 'create', fields: PRODUCT_FIELDS } };
    expect(PRODUCT_FIELDS).toHaveLength(9);
    expect(sanitizeAuditEntry(all)).toMatchObject({ after: all.after });
    // The old eight-field case still passes.
    const old = { ...entry, after: { action: 'create', fields: PRODUCT_FIELDS.slice(0, 8) } };
    expect(sanitizeAuditEntry(old)).toMatchObject({ after: old.after });
    rejection({ ...entry, after: { action: 'update', fields: [...PRODUCT_FIELDS, 'code'] } });
    rejection({ ...entry, after: { action: 'update', fields: ['image_key', 'image_key'] } });
    for (const extra of [{ imageKey: key }, { imageUrl: key }, { key }])
      rejection({ ...entry, after: { ...entry.after, ...extra } });
  });
});

describe('staff Zalo lookup audit (S34-02)', () => {
  const LINK = 'customer.zalo_link';
  const LOOKUP = 'customer.zalo_lookup';
  const linked = () => ({
    customerId: uuidv7(),
    outcome: 'linked',
    via: 'phone',
    phoneAdded: false,
    uidAdded: true,
    globalIdAdded: true,
  });
  const lookedUp = () => ({ customerId: uuidv7(), outcome: 'found', reused: false });

  it.each([
    [LINK, linked()],
    [LINK, { outcome: 'conflict' }],
    [LOOKUP, lookedUp()],
    [LOOKUP, { outcome: 'system_account', reused: true }],
  ])('%s keeps exactly its fields on the Zalo account', (action, after) => {
    const objectId = uuidv7();
    const entry = sanitizeAuditEntry({ action, actor: user(), objectId, after });
    expect(entry).toMatchObject({ objectType: 'channel_account', objectId });
    expect(entry.after).toEqual(after);
  });

  it.each([
    [LINK, linked()],
    [LOOKUP, lookedUp()],
  ])('%s refuses identifiers, unknown outcomes and the system actor', (action, after) => {
    const entry = { action, actor: user(), objectId: uuidv7(), after };
    for (const extra of [
      { phone: SENTINELS.phone },
      { uid: '1234567890' },
      { globalId: 'GLOBAL-1' },
      { outcome: SENTINELS.phone },
    ])
      rejection({ ...entry, after: { ...after, ...extra } });
    rejection({ ...entry, actor: { kind: 'system' } });
  });
});
