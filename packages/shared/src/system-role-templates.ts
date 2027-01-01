// The five system roles every tenant starts with (brief §5, docs/plan/permissions.md §2, CLAUDE.md
// invariant 3). PURE DATA, cell by cell from the §2 matrix after owner decisions #87 (KTV clinical
// `assigned`, Bác sỹ inventory.view, shift.view) and P-02 (audit.view: owner `all`, Quản lý off).
// S2 adds chat.queue (P-03 (a)) and channel.view (Q-24 (a)); S15-03 gives Quản lý channel.connect
// `branch` (Q-27 (3), ADR 0003 M9).
// System roles are read-only templates (P-01 (a)): a tenant clones one into a custom role to change
// it, so seeding (S1-05e, S1-16) copies these grants verbatim. An absent permission is not granted.
// Every scope is checked against the catalogue at compile time (PermissionScopeOf).
import type { Permission, PermissionScopeOf } from './permissions.ts';

/** Values of `roles.system_key` (erd.md §4). */
export const SYSTEM_ROLE_KEYS = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;
export type SystemRoleKey = (typeof SYSTEM_ROLE_KEYS)[number];

/** The default grants of a system role: permission → scope. */
export type SystemRoleGrants = { readonly [P in Permission]?: PermissionScopeOf<P> };

export interface SystemRoleTemplate {
  readonly key: SystemRoleKey;
  /** Default display name (Vietnamese, as in permissions.md §2). */
  readonly name: string;
  readonly grants: SystemRoleGrants;
}

const template = (key: SystemRoleKey, name: string, grants: SystemRoleGrants) =>
  Object.freeze({ key, name, grants: Object.freeze(grants) }) as SystemRoleTemplate;

export const SYSTEM_ROLE_TEMPLATES = Object.freeze({
  owner: template('owner', 'Chủ sở hữu', {
    'chat.view': 'all',
    'chat.send': 'all',
    'chat.assign': 'all',
    'chat.queue': 'all',
    'chat.recalled.view': 'all',
    'call.answer': 'all',
    'user.manage': 'all',
    'role.manage': 'all',
    'channel.connect': 'all',
    'channel.view': 'all',
    'customer.view': 'all',
    'customer.edit': 'all',
    'customer.clinical.view': 'all',
    'customer.clinical.note': 'all',
    'customer.phone.full': 'all',
    'customer.import': 'all',
    'customer.export': 'all',
    'customer.portal_invite': 'all',
    'customer.portal_code_view': 'all',
    'customer.package': 'all',
    'customer.order': 'all',
    'customer.payment': 'all',
    'customer.refund': 'all',
    'conversation.delete': 'all',
    'appointment.approve': 'all',
    'appointment.create': 'all',
    'appointment.view': 'all',
    'booking.settings': 'all',
    'portal.settings': 'all',
    'shift.manage': 'all',
    'shift.view': 'all',
    'campaign.create': 'all',
    'campaign.approve': 'all',
    'report.view': 'all',
    'inventory.view': 'all',
    'inventory.consume': 'all',
    'inventory.manage': 'all',
    'inventory.cost_view': 'all',
    'tenant.settings': 'all',
    'subscription.manage': 'all',
    'audit.view': 'all',
  }),
  manager: template('manager', 'Quản lý', {
    'chat.view': 'branch',
    'chat.send': 'branch',
    'chat.assign': 'branch',
    'chat.queue': 'branch',
    'chat.recalled.view': 'branch',
    'call.answer': 'branch',
    'user.manage': 'branch',
    'role.manage': 'branch',
    'channel.connect': 'branch',
    'channel.view': 'branch',
    // ADR 0003 M6 / A12 (S15-06a, migration 0095): Quản lý sees and serves every customer of the
    // tenant; customer.import / customer.export stay off.
    'customer.view': 'all',
    'customer.edit': 'all',
    'customer.clinical.view': 'all',
    'customer.clinical.note': 'all',
    'customer.phone.full': 'all',
    'customer.portal_invite': 'all',
    'customer.portal_code_view': 'all',
    'customer.package': 'all',
    'customer.order': 'all',
    'customer.payment': 'all',
    'customer.refund': 'all',
    'appointment.approve': 'branch',
    'appointment.create': 'branch',
    'appointment.view': 'branch',
    'booking.settings': 'branch',
    'portal.settings': 'branch',
    'shift.manage': 'branch',
    'shift.view': 'branch',
    'shift.register': 'own',
    'campaign.create': 'branch',
    'campaign.approve': 'branch',
    'report.view': 'branch',
    'inventory.view': 'branch',
    'inventory.consume': 'branch',
    'inventory.manage': 'branch',
    'inventory.cost_view': 'branch',
  }),
  doctor: template('doctor', 'Bác sỹ', {
    'chat.view': 'all',
    'chat.send': 'all',
    'customer.view': 'all',
    'customer.clinical.view': 'all',
    'customer.clinical.note': 'all',
    'appointment.view': 'own',
    'shift.view': 'branch',
    'shift.register': 'own',
    'report.view': 'own',
    'inventory.view': 'all',
  }),
  sale: template('sale', 'Sale', {
    'chat.view': 'assigned',
    'chat.send': 'assigned',
    'chat.queue': 'branch',
    'customer.view': 'assigned',
    'customer.edit': 'assigned',
    'customer.portal_invite': 'assigned',
    'customer.package': 'assigned',
    'customer.order': 'assigned',
    'customer.payment': 'assigned',
    'appointment.create': 'assigned',
    'appointment.view': 'assigned',
    'shift.view': 'branch',
    'report.view': 'own',
  }),
  technician: template('technician', 'KTV', {
    'chat.view': 'assigned',
    'chat.send': 'assigned',
    'customer.view': 'assigned',
    'customer.clinical.view': 'assigned',
    'customer.clinical.note': 'assigned',
    'appointment.view': 'own',
    'shift.view': 'branch',
    'shift.register': 'own',
    'report.view': 'own',
    'inventory.consume': 'assigned',
  }),
} as const satisfies Record<SystemRoleKey, SystemRoleTemplate>);
