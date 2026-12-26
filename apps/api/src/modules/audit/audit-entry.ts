// Audit event contract (CLAUDE.md invariants 3, 7 and 8, tenant-data skill "Audit log"). A CLOSED
// catalogue: per action its object type, whether the object id is required, the actor kinds allowed
// and the only before/after fields. AuditEntry is derived from these schemas (z.input), so a
// misspelt action, field or actor also fails at compile time. Audit stores ids and codes, never
// business content (owner decision 1(a) on #89): no free text, URLs, headers, names, phone numbers,
// message content, secrets or skin/health data. A personal or free-text field is CHANGED: stored only
// as AUDIT_CHANGED; its input must be that marker or a Sensitive (never revealed), a plain value is
// rejected. Anything else outside the contract fails closed (AUDIT_ENTRY_INVALID, no input kept).
// Request context (IP, device, request id) is metadata: a malformed value is dropped, never fatal.
// `channel.connect` is ONE system-only permission (owner at all; since S15-03 also the Quản lý at
// branch, on accounts linked to their branches); connect, QR rescan and removal are three actions
// (owner decision, 21/10, #83). Each business operation records its event in its own task.
import { isValidRequestId } from '@spamkt/logger';
import {
  APPOINTMENT_STATUSES,
  BOOKING_MESSAGE_KEYS,
  CHANNEL_KINDS,
  CLINICAL_PROFILE_FIELDS,
  CONSENT_METHODS,
  CONSENT_STATUSES,
  CONSENT_TEXT_VERSION_PATTERN,
  CUSTOMER_FIELD_TYPES,
  CUSTOMER_GRANT_CLOSE_REASONS,
  CUSTOMER_GRANT_SOURCES,
  CUSTOMER_ORDER_STATUSES,
  CUSTOMER_PAYMENT_METHODS,
  CUSTOMER_PAYMENT_RECORD_METHODS,
  CUSTOMER_RETURN_HANDLINGS,
  CUSTOMER_STAGES,
  CUSTOMER_MATCH_OUTCOMES,
  CUSTOMER_TIERS,
  INVENTORY_SETTINGS_FIELDS,
  ORDER_ITEM_QUANTITY_MAX,
  ORDER_RETURN_LINES_MAX,
  OVERLAP_OVERRIDE_REASON_CODES,
  REMINDER_KINDS,
  SEGMENT_FILTER_FIELDS,
  SLA_MINUTES_MAX,
  SLA_MINUTES_MIN,
  STOCK_DOCUMENT_KINDS,
  auditPermissionGrantSchema,
} from '@spamkt/shared';
import { z } from 'zod';
import {
  CUSTOMER_ASSIGNEE_KINDS,
  LOCKOUT_LEVEL_MAX,
  SESSION_REVOKE_REASONS,
} from '../../db/schema/index.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';

/** The only value a CHANGED field is stored as: a language-neutral code the UI translates. */
export const AUDIT_CHANGED = 'changed';

const CODE = /^[a-z][a-z0-9_]{0,62}$/;
const MAX_LIST = 200;

// Field kinds: bounded shapes only. No kind accepts arbitrary text.
const code = z.string().regex(CODE);
const uuid = z.uuid();
const uuids = z.array(uuid).max(MAX_LIST);
const count = z.number().int().min(0).max(2_147_483_647);
/**
 * `{ permission, scope }` snapshots: unknown permissions and scopes are rejected, but not a pair the
 * catalogue no longer accepts, so a role's history stays recordable after a scope-set change.
 */
const grants = z.array(auditPermissionGrantSchema).max(MAX_LIST);
const changed = z.union([z.literal(AUDIT_CHANGED), z.custom<Sensitive<unknown>>(Sensitive.is)]);
const flag = z.boolean();
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const dateStr = z.iso.date();

// Actors. `anonymous` is an unauthenticated caller (failed login, or user.password_set whose
// objectId comes from the stored token, never the request): no id, username or phone. No
// action is performed by the Zalo gateway yet (audit_logs still allows 'gateway' for later).
const userActor = z.strictObject({ kind: z.literal('user'), id: uuid });
const systemActor = z.strictObject({ kind: z.literal('system'), id: uuid.optional() });
const anonymousActor = z.strictObject({ kind: z.literal('anonymous') });
// The linked customer acting in the customer app; never a staff user, never on a BY_USER action.
const customerActor = z.strictObject({ kind: z.literal('customer'), id: uuid });
type ActorSchema =
  typeof userActor | typeof systemActor | typeof anonymousActor | typeof customerActor;
export type AuditActor = z.input<ActorSchema>;
const BY_USER = [userActor] as const;
// S15-14b: a staff merge, or the system merging a clean provisional profile by Zalo globalId.
const BY_USER_OR_SYSTEM = [userActor, systemActor] as const;
const REQUIRED = uuid; // object id when the action targets an object
const OPTIONAL = uuid.optional(); // only where none may be known (failed login)

type Actors = readonly [ActorSchema, ...ActorSchema[]];
type IdSchema = typeof REQUIRED | typeof OPTIONAL;
type Fields = Record<string, z.ZodType>;
const define = <const A extends Actors, O extends IdSchema, F extends Fields>(
  objectType: string,
  actors: A,
  objectId: O,
  fields = {} as F,
) => Object.freeze({ objectType, actors, objectId, fields: Object.freeze(fields) });

const identifierField = z.enum(['phone', 'email']);
// Non-identifier profile fields only: phone and email edits are audited by user.identifier_changed.
const profileField = z.enum(['full_name']);
const distinct = (list: readonly unknown[]) => new Set(list).size === list.length;
const roleFields = { name: changed, permissions: grants };
// branchId null: the chain-wide location (every branch).
const assignmentFields = { roleId: uuid, branchId: uuid.nullable() };
const channelFields = { branchId: uuid, channelType: z.enum(CHANNEL_KINDS) };
const assigneeFields = {
  userId: uuid,
  kind: z.enum(CUSTOMER_ASSIGNEE_KINDS),
  mode: z.enum(['auto', 'manual']),
  conversationId: uuid,
};
// S13-04a: a portal customer grants or withdraws their own portal_clinical_view consent.
const portalConsentFields = {
  consentId: uuid,
  kind: z.enum(['portal_clinical_view']),
  method: z.enum(['customer_app']),
  textVersion: z.string().regex(CONSENT_TEXT_VERSION_PATTERN),
};
const defChange = z.enum(['created', 'updated', 'archived', 'restored']);
// S3-10d: the editable customer columns (PATCH /customers/:id), in their audit order.
export const CUSTOMER_UPDATED_FIELDS = [
  'full_name',
  'customer_code',
  'birth_date',
  'gender',
  'address',
  'tier',
  'stage',
  'custom_fields',
] as const;
const customerColumn = z.enum(CUSTOMER_UPDATED_FIELDS);
// S13-01a: what a package edit changed (names only).
export const CUSTOMER_PACKAGE_UPDATED_FIELDS = [
  'title',
  'branch_id',
  'expires_on',
  'reference_price_vnd',
  'internal_note',
  'items',
] as const;
// S4-05c: service catalogue columns and per-branch service columns (service.changed).
export const SERVICE_CHANGED_FIELDS = [
  'name',
  'category',
  'description',
  'duration_minutes',
  'cleanup_minutes',
  'price_vnd',
  'requires_doctor',
  'resource_kind',
  'sort_order',
  'status',
  'branch_enabled',
  'branch_duration_minutes',
  'branch_cleanup_minutes',
  'image_key',
] as const;
const serviceColumn = z.enum(SERVICE_CHANGED_FIELDS);
// S13-08a: service package catalogue columns (booking.package_catalog_changed); names only.
export const SERVICE_PACKAGE_CHANGED_FIELDS = [
  'name',
  'description',
  'image_key',
  'reference_price_vnd',
  'sort_order',
  'status',
  'items',
  'valid_days',
] as const;
// S32-04: voucher catalogue columns (billing.voucher_catalog_changed); names only.
export const VOUCHER_CHANGED_FIELDS = [
  'name',
  'face_value_vnd',
  'sale_price_vnd',
  'valid_days',
  'sort_order',
  'status',
] as const;
export const PRODUCT_CHANGED_FIELDS = [
  'code',
  'name',
  'category',
  'kind',
  'base_unit',
  'units',
  'status',
  'sale_price_vnd',
  'image_key',
] as const;
export const SUPPLIER_CHANGED_FIELDS = [
  'name',
  'contact_name',
  'phone_e164',
  'email',
  'note',
  'status',
] as const;
// S4-05d: resource columns (resource.changed).
export const RESOURCE_CHANGED_FIELDS = ['name', 'kind', 'capacity', 'status'] as const;
// S4-05d2: groups of branch booking settings (branch.booking_settings_changed).
export const BRANCH_BOOKING_SETTING_FIELDS = [
  'min_lead_minutes',
  'max_advance_days',
  'slot_step_minutes',
  'opening_hours',
  'closures',
  'use_shifts',
] as const;
// S4-05e: staff_skill.changed codes (ids and booleans only, never a name).
export const STAFF_SKILL_CHANGED_FIELDS = ['is_doctor', 'status', 'services'] as const;
export const SEGMENT_CHANGED_FIELDS = ['name', 'status', ...SEGMENT_FILTER_FIELDS] as const;
export const SHIFT_TEMPLATE_CHANGED_FIELDS = ['name', 'status', 'segments'] as const;
export const SHIFT_CHANGE_MODES = [
  'set',
  'clear',
  'copy_week',
  'repeat_weeks',
  'swap',
  'bulk_set',
  'bulk_clear',
] as const;
const campaignFields = {
  name: changed,
  template: changed, // message content: never stored
  image: changed, // US-CMP-26: no file name or key
  audience: changed,
  audienceOptions: changed,
  startsAt: changed, // S6-08b
  trigger: z.literal(AUDIT_CHANGED),
  steps: z.literal(AUDIT_CHANGED),
  endsAt: z.literal(AUDIT_CHANGED),
  kind: z.enum(['broadcast', 'event', 'drip', 'reactivation']),
  sendWindowStart: hhmm,
  sendWindowEnd: hhmm,
  maxPerCustomerPerWeek: count,
  hourlyLimit: count,
  dailyLimit: count,
  branchIds: uuids,
};

/** Every auditable action. Names are dotted lowercase codes (audit_logs_action_format). */
export const AUDIT_ACTIONS = Object.freeze({
  // objectId is the tenant id; targetId identifies the changed tenant, branch or service.
  'portal.settings_changed': define('portal_settings', BY_USER, REQUIRED, {
    target: z.enum(['tenant', 'branch', 'service', 'package', 'product']),
    targetId: uuid,
    fields: z.array(code).min(1).max(20).refine(distinct),
  }),
  // S11-03a: customer-portal auth. objectId: the customer account (portal.proof_*: the proof's id).
  // No phone, code, ticket, token or password ever appears: ids and closed enums only.
  'portal.login': define('customer_account', [customerActor], REQUIRED),
  'portal.logout': define('customer_account', [customerActor], REQUIRED),
  // S12-03b: objectId is the customer push subscription; ids and the closed enum only (no endpoint or keys).
  'portal.push_subscription_changed': define(
    'customer_push_subscription',
    [customerActor],
    REQUIRED,
    {
      action: z.enum(['registered', 'removed']),
    },
  ),
  'portal.password_reset': define('customer_account', [customerActor], REQUIRED),
  'portal.password_changed': define('customer_account', [customerActor], REQUIRED),
  'portal.login_failed': define('customer_account', [anonymousActor], REQUIRED, {
    reason: z.enum(['locked']),
  }),
  'portal.proof_consumed': define('customer_proof', [anonymousActor], REQUIRED, {
    purpose: z.enum(['register', 'reset']),
    source: z.enum(['remote', 'counter']),
  }),
  'portal.proof_invalidated': define('customer_proof', [anonymousActor], REQUIRED, {
    purpose: z.enum(['register', 'reset']),
    source: z.enum(['remote', 'counter']),
  }),
  'portal.registered': define('customer_account', [customerActor], REQUIRED, {
    via: z.enum(['phone', 'zalo_uid', 'global_id', 'counter', 'created']),
    source: z.enum(['remote', 'counter']),
    phoneAdded: flag,
    uidAdded: flag,
    globalIdAdded: flag,
  }),
  'portal.register_conflict': define('customer_proof', [anonymousActor], REQUIRED, {
    reason: z.enum(['owners_differ', 'uid_other', 'global_id_other']),
    source: z.enum(['remote', 'counter']),
  }),
  'portal.sessions_revoked': define(
    'customer_account',
    [customerActor, systemActor, userActor],
    REQUIRED,
    {
      reason: z.enum(['password_reset', 'merged', 'tenant_cutoff', 'staff']),
      count,
    },
  ),
  // S11-06a: a staff user issues a one-time counter code for a customer profile. objectId: the
  // customer_verification_codes row; no code, phone or identity ever appears.
  'portal.code_issued': define('customer_proof', BY_USER, REQUIRED, {
    purpose: z.enum(['register', 'reset']),
    source: z.enum(['counter']),
    customerId: uuid,
    // S24-03a2: who asked for the code. 'conversation' (S24-03c) names the chat and the confirming user.
    origin: z.enum(['customer', 'conversation']),
    conversationId: uuid.optional(),
    confirmedBy: uuid.optional(),
  }),
  // S24-03a2: a holder of customer.portal_code_view read the retained counter code. objectId: the
  // customer_verification_codes row; the code itself never appears.
  'portal.code_revealed': define('customer_proof', BY_USER, REQUIRED, { customerId: uuid }),
  // S24-03a2: the counter code was handed to the customer through the conversation (S24-03c).
  'portal.code_delivered': define('customer_proof', BY_USER, REQUIRED, {
    origin: z.enum(['conversation']),
    delivery: z.enum(['sent', 'not_sent', 'unknown']),
  }),
  'shift.changed': define('branch', BY_USER, REQUIRED, {
    mode: z.enum(SHIFT_CHANGE_MODES),
    createdCount: count,
    removedCount: count,
    skippedCount: count,
    affectedCount: count,
    fromDate: dateStr,
    toDate: dateStr,
    userId: uuid.optional(),
  }),
  'shift_swap.requested': define('shift_swap', BY_USER, REQUIRED, {
    branchId: uuid,
    userId: uuid,
  }),
  'shift_swap.cancelled': define('shift_swap', BY_USER, REQUIRED, {
    branchId: uuid,
    userId: uuid,
  }),
  'shift_swap.decided': define('shift_swap', BY_USER, REQUIRED, {
    branchId: uuid,
    userId: uuid,
    status: z.enum(['approved', 'rejected']),
  }),
  // Tenant authentication (S1-07; US-TEN-01..03, US-AUD-01). Never the submitted identifier, a
  // password, a token or a digest: only which KIND of identifier was typed, ids and closed codes.
  // objectId: the user who logged in; sessionId the session it opened.
  'auth.login_succeeded': define('user', BY_USER, REQUIRED, {
    method: z.enum(['password', 'password_otp']),
    identifierKind: z.enum(['phone', 'email']),
    sessionId: uuid,
  }),
  // Standalone only (AuditWriter.recordStandalone): objectId is the matched user's id, if any.
  // `malformed_identifier`: neither a phone nor an email; `invited`: no password set yet;
  // `tenant_suspended`: the host's tenant is suspended (no user is looked up); `rate_limited`: the
  // first IP-limit refusal of a window (later ones in that window are not audited).
  'auth.login_failed': define('user', [anonymousActor], OPTIONAL, {
    method: z.enum(['password', 'password_otp']),
    identifierKind: z.enum(['phone', 'email']),
    reason: z.enum([
      'invalid_credentials',
      'locked',
      'disabled',
      'invited',
      'unknown_user',
      'malformed_identifier',
      'otp_failed',
      'tenant_suspended',
      'rate_limited',
    ]),
  }),
  // objectId: the session the user closed (its auth.session_revoked, reason self, goes with it).
  'auth.logout': define('session', BY_USER, REQUIRED, { userId: uuid }),
  // objectId: the revoked session. `reason` is required and fixes the actor (SESSION_REVOKER):
  // a user revokes for self, manager and user_disabled; the system for refresh_reuse,
  // password_changed and tenant_suspended.
  'auth.session_revoked': define('session', [userActor, systemActor], REQUIRED, {
    userId: uuid,
    reason: z.enum(SESSION_REVOKE_REASONS),
  }),
  // objectId: the user whose account lock was cleared: by the system once an expired lock is met
  // at the next attempt, or by a manager unlocking the account (S1-09).
  'auth.lockout_cleared': define('user', [systemActor, userActor], REQUIRED, {
    lockoutLevel: z.number().int().min(0).max(LOCKOUT_LEVEL_MAX),
  }),
  // basedOnRoleId: the cloned source (provenance), absent for a role made from scratch.
  'role.created': define('role', BY_USER, REQUIRED, {
    ...roleFields,
    basedOnRoleId: uuid.optional(),
  }),
  // name: CHANGED only when the name changed (the value is never stored); permissions: the full
  // list after, only when the grants changed. nameChanged / grantsChanged say what the edit touched.
  // grantsAdded / grantsRemoved: {permission, scope} pairs; grantsScopeChanged: the NEW scope in
  // `after` and the OLD scope in `before`, so an auditor can rebuild the change.
  'role.updated': define('role', BY_USER, REQUIRED, {
    ...roleFields,
    nameChanged: flag,
    grantsChanged: flag,
    grantsAdded: grants,
    grantsRemoved: grants,
    grantsScopeChanged: grants,
  }),
  'role.deleted': define('role', BY_USER, REQUIRED, roleFields),
  // objectId: the user whose role changed.
  'user_role.assigned': define('user', BY_USER, REQUIRED, assignmentFields),
  'user_role.revoked': define('user', BY_USER, REQUIRED, assignmentFields),
  // Staff accounts (S1-13; US-TEN-01). objectId: the user. Ids, counts and field names only: never
  // a name, phone, email, activation link, token or digest. user.created: the account starts
  // invited with `assignmentCount` assignments (each also recorded as user_role.assigned).
  'user.created': define('user', BY_USER, REQUIRED, {
    status: z.literal('invited'),
    assignmentCount: count.min(1),
  }),
  // A non-identifier profile edit (the name): `fields` names what changed, never the values.
  'user.updated': define('user', BY_USER, REQUIRED, {
    fields: z.array(profileField).min(1).max(1).refine(distinct),
  }),
  // A login identifier (phone and/or email) changed; `fields` says which, never the values.
  'user.identifier_changed': define('user', BY_USER, REQUIRED, {
    fields: z.array(identifierField).min(1).max(2).refine(distinct),
  }),
  // Account status (S1-09; US-TEN-06). objectId: the user disabled or enabled again.
  'user.disabled': define('user', BY_USER, REQUIRED),
  'user.enabled': define('user', BY_USER, REQUIRED),
  // Self-service password change (S1-09d). objectId: the user. Only the marker, never a hash.
  'user.password_changed': define('user', BY_USER, REQUIRED, { password: changed }),
  // Credential links (S1-10; US-TEN-01, US-TEN-06). objectId: the user the link is for. No field:
  // never the token, the link, its digest or its expiry; a new link replaces the earlier one.
  'user.activation_link_created': define('user', BY_USER, REQUIRED),
  'user.password_reset_link_created': define('user', BY_USER, REQUIRED),
  // A link consumed: the password was set (activation or reset). The caller is anonymous (the token
  // is the proof); objectId comes from the stored token, never from the request.
  'user.password_set': define('user', [anonymousActor], REQUIRED, {
    password: changed,
    purpose: z.enum(['activation', 'password_reset']),
  }),
  // Branch lifecycle (S1-12; US-TEN-09). objectId: the branch. branch.updated: `fields` names the profile fields changed, never their values.
  'branch.created': define('branch', BY_USER, REQUIRED),
  'branch.updated': define('branch', BY_USER, REQUIRED, { fields: z.array(code).max(MAX_LIST) }),
  'branch.archived': define('branch', BY_USER, REQUIRED),
  // S16-11b: the whole default set copied into a new branch (objectId: the branch); ids only: booking frame,
  // sample-service offer, shift templates, weekly schedules and the default warehouse `Kho chính` (S27-03).
  // The warehouse has no separate action.
  'branch.booking_defaults_applied': define('branch', BY_USER, REQUIRED),
  'channel.connected': define('channel_account', BY_USER, REQUIRED, channelFields),
  'channel.rescanned': define('channel_account', BY_USER, REQUIRED, channelFields),
  'channel.sync_requested': define('channel_account', BY_USER, REQUIRED, channelFields),
  'channel.removed': define('channel_account', BY_USER, REQUIRED, channelFields),
  // S15-03b (ADR 0003 M9): an account's branch list or default changed (objectId: the account);
  // the sorted branch ids and the branches it is the default of, ids only.
  'channel_account.branches_changed': define('channel_account', BY_USER, REQUIRED, {
    branchIds: uuids,
    defaultBranchIds: uuids,
  }),
  /** One event per view of skin/health data; `sections` names what was shown, never its content.
   * S3-12c: `itemIds` the note/photo ids the read returned (ids only).
   * S10-02c: a customer may view only their own record. */
  'customer.clinical_viewed': define('customer', [userActor, customerActor], REQUIRED, {
    sections: z.array(code).max(MAX_LIST),
    itemIds: uuids,
  }),
  // S3-12c (Q-28 (1a)+(3a), brainstorm §3.4, §3.7): objectId the kept customer; ids and codes only.
  // A consent recorded or withdrawn (append-only); textVersion is the tenant's version label.
  'customer.consent_changed': define('customer', BY_USER, REQUIRED, {
    consentId: uuid,
    kind: z.enum(['clinical_data']),
    status: z.enum(CONSENT_STATUSES),
    method: z.enum(CONSENT_METHODS),
    textVersion: z.string().regex(CONSENT_TEXT_VERSION_PATTERN),
    branchId: uuid,
  }),
  // S13-04a: the portal customer's own consent (objectId = actor id); ids and codes only.
  'customer.consent_granted': define('customer', [customerActor], REQUIRED, portalConsentFields),
  'customer.consent_withdrawn': define('customer', [customerActor], REQUIRED, portalConsentFields),
  // S6-06a (Q-51 (a)): opt-out or opt-in of the kept profile; ids and codes only, never message text.
  'customer.opt_out_changed': define('customer', [userActor, systemActor], REQUIRED, {
    action: z.enum(['opted_out', 'opted_in']),
    source: z.enum(['customer_keyword', 'staff']),
    reasonCode: z.enum(['keyword', 'customer_request', 'entered_by_mistake']),
  }),
  // A clinical item written: never its content, a file name or object key. `fields` (profile
  // only) names the profile fields changed, never their values.
  'customer.clinical_changed': define('customer', BY_USER, REQUIRED, {
    section: z.enum(['profile', 'note', 'photo']),
    action: z.enum(['created', 'updated', 'deleted']),
    itemId: uuid,
    fields: z.array(z.enum(CLINICAL_PROFILE_FIELDS)).min(1).max(3).refine(distinct),
  }),
  // S13-03a: one appointment's session metrics saved (values never logged: ids and codes only).
  'customer.clinical_metrics_saved': define('customer', BY_USER, REQUIRED, {
    appointmentId: uuid,
    metricsId: uuid,
    action: z.enum(['created', 'updated']),
  }),
  // S13-03a: a note or photo shown to / hidden from the customer in the app (ids and codes only).
  'customer.clinical_visibility_changed': define('customer', BY_USER, REQUIRED, {
    itemKind: z.enum(['note', 'photo']),
    itemId: uuid,
    from: z.enum(['customer', 'internal']),
    to: z.enum(['customer', 'internal']),
  }),
  'customer.phone_viewed': define('customer', BY_USER, REQUIRED),
  /** A message page shown with phones unmasked (text, sender names, file names): one per page. */
  'conversation.phone_viewed': define('conversation', BY_USER, REQUIRED),
  // objectId: the export job; its scope is in branchIds/fields.
  'customer.exported': define('customer_export', BY_USER, REQUIRED, {
    format: z.enum(['csv', 'xlsx']),
    rowCount: count,
    branchIds: uuids,
    fields: z.array(code).max(MAX_LIST),
    fullPhone: flag,
  }),
  // S7-14b: objectId = the import (customer_imports.id); actor = its confirmed_by. Final status
  // and counts only: never a name, phone, branch or tag value from the file.
  'customer.imported': define('customer_import', BY_USER, REQUIRED, {
    status: z.enum(['completed', 'failed']),
    created: count,
    duplicate: count,
    invalid: count,
  }),
  // Match import: matched = customers it was applied to. The per-row result is customer_import_rows.
  'customer.match_imported': define('customer_import', BY_USER, REQUIRED, {
    status: z.enum(['completed', 'failed']),
    matched: count,
    unmatched: count,
  }),
  // A list confirmed into a segment; ids only.
  'customer.import_segmented': define('customer_import', BY_USER, REQUIRED, {
    segmentId: uuid,
    channelAccountId: uuid,
  }),
  // Staff decided an uncertain row; lookup (it is someone else) has no customer yet.
  'customer.import_row_decided': define('customer_import', BY_USER, REQUIRED, {
    decision: z.enum(['merge', 'create', 'lookup']),
    customerId: uuid.optional(),
  }),
  // A result list of a match import downloaded as .xlsx.
  'customer.import_downloaded': define('customer_import', BY_USER, REQUIRED, {
    outcome: z.enum(CUSTOMER_MATCH_OUTCOMES),
    rowCount: count,
  }),
  'conversation.deleted': define('conversation', BY_USER, REQUIRED, {
    branchId: uuid,
    channelAccountId: uuid,
  }),
  // Customer assignees (S3-06a; US-INB-09, US-INB-10). objectId: the customer; ids and codes only.
  // mode `auto`: the first reply into the queue (actor = that sender); `manual`: chat.assign.
  'customer.assignee_added': define('customer', BY_USER, REQUIRED, assigneeFields),
  'customer.assignee_removed': define('customer', BY_USER, REQUIRED, assigneeFields),
  // S3-07a (US-INB-11): an internal note soft deleted by its author. objectId: the note; never
  // its body.
  'internal_note.deleted': define('internal_note', BY_USER, REQUIRED, { conversationId: uuid }),
  // S3-09 (US-INB-16, Q-10): objectId the message; never its text, sender or file names.
  'message.recalled_viewed': define('message', BY_USER, REQUIRED, { conversationId: uuid }),
  // S3-14b (US-PUSH-02, -09): objectId = subscription id; never the endpoint or keys. Deletions at
  // session end are covered by auth.session_revoked (same transaction).
  'push.subscription_changed': define('push_subscription', BY_USER, REQUIRED, {
    action: z.enum(['registered', 'removed', 'evicted', 'expired']),
  }),
  // S3-08b (US-INB-13): objectId the reply; never its title or body. branchId null: whole spa.
  'quick_reply.changed': define('quick_reply', BY_USER, REQUIRED, {
    action: z.enum(['created', 'updated', 'deleted']),
    branchId: uuid.nullable(),
  }),
  // S3-10c: ids and codes only, never a tag name, field label, option or value. `key` is the code
  // the tenant gave the field definition, not customer data.
  'customer_tag_def.changed': define('customer_tag_def', BY_USER, REQUIRED, {
    action: defChange,
  }),
  'customer_field_def.changed': define('customer_field_def', BY_USER, REQUIRED, {
    action: defChange,
    key: code,
    type: z.enum(CUSTOMER_FIELD_TYPES),
  }),
  // S4-05c (permissions.md §7.3): objectId the service; column codes only, never a name,
  // category, description or value. branchId: a per-branch row (branch_* codes).
  'service.changed': define('service', BY_USER, REQUIRED, {
    action: defChange,
    fieldCodes: z.array(serviceColumn).min(1).max(SERVICE_CHANGED_FIELDS.length).refine(distinct),
    branchId: uuid,
  }),
  // S13-08a: the service package catalogue; objectId the package. Column codes only, never a name,
  // description, price or image key.
  'booking.package_catalog_changed': define('service_package', BY_USER, REQUIRED, {
    action: z.enum(['created', 'updated', 'archived', 'restored', 'image_changed']),
    fieldCodes: z.array(z.enum(SERVICE_PACKAGE_CHANGED_FIELDS)).min(1).max(8).refine(distinct),
  }),
  // S32-04: the voucher catalogue; objectId the voucher. Column codes only, never a name, face
  // value or price.
  'billing.voucher_catalog_changed': define('voucher', BY_USER, REQUIRED, {
    action: z.enum(['created', 'updated', 'archived', 'restored']),
    fieldCodes: z.array(z.enum(VOUCHER_CHANGED_FIELDS)).min(1).max(6).refine(distinct),
  }),
  // objectId the import; counts by outcome only, no row, name or file key.
  'booking.package_catalog_imported': define('service_package_import', BY_USER, REQUIRED, {
    status: z.enum(['completed', 'failed']),
    created: count,
    updated: count,
    invalid: count,
  }),
  // objectId the import; counts by outcome only, no row, name, SKU, quantity detail or file key.
  'inventory.product_catalog_imported': define('product_import', BY_USER, REQUIRED, {
    status: z.literal('completed'),
    created: count,
    updated: count,
    invalid: count,
    documents: count,
    stockLines: count,
  }),
  'inventory.product_changed': define('product', BY_USER, REQUIRED, {
    action: z.enum(['create', 'update', 'archive', 'restore']),
    fields: z
      .array(z.enum(PRODUCT_CHANGED_FIELDS))
      .min(1)
      .max(PRODUCT_CHANGED_FIELDS.length)
      .refine(distinct),
  }),
  'inventory.product_price_changed': define('product', BY_USER, REQUIRED, {
    fromVnd: count.nullable(),
    toVnd: count.nullable(),
  }),
  'inventory.supplier_changed': define('supplier', BY_USER, REQUIRED, {
    action: z.enum(['create', 'update', 'archive', 'restore']),
    fields: z
      .array(z.enum(SUPPLIER_CHANGED_FIELDS))
      .min(1)
      .max(SUPPLIER_CHANGED_FIELDS.length)
      .refine(distinct),
  }),
  'inventory.warehouse_changed': define('warehouse', BY_USER, REQUIRED, {
    action: z.enum(['create', 'update', 'archive', 'restore', 'set_default']),
    branchId: uuid.nullable(),
  }),
  'inventory.norms_replaced': define('service_material_norm_set', BY_USER, REQUIRED, {
    serviceId: uuid,
    lineCount: count,
  }),
  'inventory.settings_changed': define('inventory_settings', BY_USER, REQUIRED, {
    fields: z.array(z.enum(INVENTORY_SETTINGS_FIELDS)).min(1).max(3).refine(distinct),
  }),
  'inventory.min_levels_changed': define('warehouse', BY_USER, REQUIRED, {
    warehouseId: uuid,
    count,
  }),
  'inventory.document_posted': define('stock_document', BY_USER, REQUIRED, {
    documentId: uuid,
    kind: z.enum(STOCK_DOCUMENT_KINDS),
    source: z.enum(['manual', 'auto_retry', 'purchase_receipt']),
    lineCount: count,
    warehouseIds: z.array(uuid).min(1).max(2),
    appointmentId: uuid.optional(),
    customerOrderId: uuid.optional(),
  }),
  'inventory.document_reversed': define('stock_document', BY_USER, REQUIRED, {
    documentId: uuid,
    reversalId: uuid,
  }),
  'inventory.pending_issue_resolved': define('stock_pending_issue', BY_USER, REQUIRED, {
    pendingIssueId: uuid,
    outcome: z.enum(['retried', 'dismissed']),
  }),
  'inventory.auto_deducted': define('appointment', [systemActor], REQUIRED, {
    appointmentId: uuid,
    documentId: uuid.nullable(),
    reasonCode: z.enum(['no_default_warehouse']).nullable(),
    lineCount: count,
    deductedCount: count,
    pendingCount: count,
  }),
  'inventory.purchase_order_changed': define('purchase_order', BY_USER, REQUIRED, {
    action: z.enum(['create', 'update', 'approve', 'cancel', 'close']),
  }),
  'inventory.purchase_order_received': define('purchase_order', BY_USER, REQUIRED, {
    purchaseOrderId: uuid,
    documentId: uuid,
    lineCount: count,
    status: z.enum(['partially_received', 'completed']),
  }),
  // S4-05d: objectId the resource; ids and column codes only, never a name, a closure reason or
  // a date.
  'resource.changed': define('resource', BY_USER, REQUIRED, {
    branchId: uuid,
    fieldCodes: z
      .array(z.enum(RESOURCE_CHANGED_FIELDS))
      .min(1)
      .max(RESOURCE_CHANGED_FIELDS.length)
      .refine(distinct),
  }),
  'branch.booking_settings_changed': define('branch', BY_USER, REQUIRED, {
    fieldCodes: z
      .array(z.enum(BRANCH_BOOKING_SETTING_FIELDS))
      .min(1)
      .max(BRANCH_BOOKING_SETTING_FIELDS.length)
      .refine(distinct),
    closuresAdded: count,
    closuresRemoved: count,
  }),
  'segment.changed': define('segment', BY_USER, REQUIRED, {
    change: z.enum(['created', 'updated', 'archived', 'restored']),
    branchId: uuid.nullable(),
    fieldCodes: z.array(z.enum(SEGMENT_CHANGED_FIELDS)).min(1).max(17).refine(distinct),
  }),
  'shift_template.changed': define('shift_template', BY_USER, REQUIRED, {
    branchId: uuid,
    fieldCodes: z.array(z.enum(SHIFT_TEMPLATE_CHANGED_FIELDS)).min(1).max(3).refine(distinct),
    segmentCount: count,
  }),
  'time_off.requested': define('time_off', BY_USER, REQUIRED, {
    branchId: uuid,
    userId: uuid,
    allDay: flag,
  }),
  'time_off.created_by_manager': define('time_off', BY_USER, REQUIRED, {
    branchId: uuid,
    userId: uuid,
    allDay: flag,
  }),
  'time_off.cancelled': define('time_off', BY_USER, REQUIRED, {
    branchId: uuid,
    userId: uuid,
    allDay: flag,
  }),
  'time_off.decided': define('time_off', BY_USER, REQUIRED, {
    branchId: uuid,
    userId: uuid,
    status: z.enum(['approved', 'rejected']),
    affectedCount: count,
  }),
  'staff_skill.changed': define('user', BY_USER, REQUIRED, {
    branchId: uuid,
    fieldCodes: z
      .array(z.enum(STAFF_SKILL_CHANGED_FIELDS))
      .min(1)
      .max(STAFF_SKILL_CHANGED_FIELDS.length)
      .refine(distinct),
    isDoctor: flag,
    status: z.enum(['active', 'inactive']),
    addedServiceIds: z.array(uuid).max(300), // BOOKING_SERVICE_MAX
    // Archived services can accumulate beyond the active catalogue limit.
    removedServiceIds: z.array(uuid),
  }),
  'customer.tag_added': define('customer', BY_USER, REQUIRED, { tagId: uuid }),
  'customer.tag_removed': define('customer', BY_USER, REQUIRED, { tagId: uuid }),
  // S3-11b: ids and codes only, never the phone.
  'customer.identity_changed': define('customer', BY_USER, REQUIRED, {
    action: z.enum(['added', 'changed', 'removed']),
    kind: z.enum(['phone']),
    identityId: uuid,
    previousIdentityId: uuid.optional(),
  }),
  // S3-11e: ids only. objectId: the kept customer; mergeId: its customer_merges row. S15-14b: the
  // system actor is the automatic merge of a clean provisional profile (ADR 0003 M18).
  'customer.merged': define('customer', BY_USER_OR_SYSTEM, REQUIRED, {
    mergedCustomerId: uuid,
    mergeId: uuid,
  }),
  // S19-03a: customer orders; ids, counts and VND totals only, never a reason, name or phone.
  'customer.order_created': define('customer_order', BY_USER, REQUIRED, {
    customerId: uuid,
    branchId: uuid,
    itemCount: count,
    totalVnd: z.int().min(0),
    stockDocumentId: uuid.optional(),
    warehouseId: uuid.optional(),
  }),
  'customer.order_cancelled': define('customer_order', BY_USER, REQUIRED, {
    status: z.enum(CUSTOMER_ORDER_STATUSES),
    customerId: uuid,
    itemCount: count,
    totalVnd: z.int().min(0),
    reversalDocumentId: uuid.optional(),
    // S32-02c: what the cancel released from the balance ledger (VND, only when above 0).
    creditReleasedVnd: z.int().min(0).optional(),
    grantReturnedVnd: z.int().min(0).optional(),
    grantLostVnd: z.int().min(0).optional(),
  }),
  // S33-03c: a partial return; ids, quantities, VND and the handling only, never the reason or a cost.
  'customer.order_returned': define('customer_order', BY_USER, REQUIRED, {
    customerId: uuid,
    branchId: uuid,
    totalValueVnd: z.int().min(0),
    stockDocumentId: uuid.optional(),
    lines: z
      .array(
        z.strictObject({
          orderItemId: uuid,
          quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
          valueVnd: z.int().min(0),
          handling: z.enum(CUSTOMER_RETURN_HANDLINGS).nullable(),
          grantId: uuid.nullable(),
        }),
      )
      .min(1)
      .max(ORDER_RETURN_LINES_MAX),
  }),
  // S19-04a: customer payments; ids, method and VND amount only, never a reason or phone.
  'customer.payment_recorded': define('customer_payment', BY_USER, REQUIRED, {
    customerId: uuid,
    branchId: uuid,
    orderId: uuid.nullable(),
    amountVnd: z.int().min(1),
    method: z.enum(CUSTOMER_PAYMENT_RECORD_METHODS),
    // S32-03: a credit's slices (grant id or null for cash, VND), ids and amounts only.
    // No max length: the V3 ledger spends every grant a customer holds, so the audit entry
    // must list every slice or the payment transaction would roll back (AUDIT_ENTRY_INVALID).
    allocations: z
      .array(z.strictObject({ grantId: uuid.nullable(), amountVnd: z.int().min(1) }))
      .min(1)
      .optional(),
  }),
  // S32-02d: balance grants; ids, VND, enums and one date only, never a reason, note, name or phone.
  'customer.balance_granted': define('customer_payment', BY_USER, REQUIRED, {
    customerId: uuid,
    branchId: uuid,
    amountVnd: z.int().min(1),
    source: z.enum(CUSTOMER_GRANT_SOURCES),
    expiresOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    orderItemId: uuid.optional(),
  }),
  'customer.balance_grant_closed': define('customer_payment', BY_USER_OR_SYSTEM, REQUIRED, {
    customerId: uuid,
    grantId: uuid,
    amountVnd: z.int().min(1),
    closeReason: z.enum(CUSTOMER_GRANT_CLOSE_REASONS),
  }),
  'customer.payment_reversed': define('customer_payment', BY_USER, REQUIRED, {
    customerId: uuid,
    branchId: uuid,
    orderId: uuid.nullable(),
    amountVnd: z.int().min(1),
    method: z.enum(CUSTOMER_PAYMENT_METHODS),
    reversesPaymentId: uuid,
  }),
  // S13-01a: customer packages; ids, counts and codes only, never a title, note or reason.
  'customer.package_created': define('customer_package', BY_USER, REQUIRED, {
    customerId: uuid,
    branchId: uuid.nullable(),
    itemCount: count,
    totalSessions: count,
    catalogPackageId: uuid.optional(), // S25-07: the template id only
    discountVnd: z.int().min(0).optional(), // S31-01: custom package sale
    kind: z.literal('time').optional(), // S31-03: absent for a session package
    validDays: z.int().min(1).optional(),
  }),
  'customer.package_updated': define('customer_package', BY_USER, REQUIRED, {
    customerId: uuid,
    fields: z.array(z.enum(CUSTOMER_PACKAGE_UPDATED_FIELDS)).min(1).max(6).refine(distinct),
  }),
  'customer.package_cancelled': define('customer_package', BY_USER, REQUIRED, {
    customerId: uuid,
  }),
  'customer.package_adjusted': define('customer_package', BY_USER, REQUIRED, {
    customerId: uuid,
    itemId: uuid,
    usageId: uuid,
    kind: z.enum(['manual_use', 'manual_reversal']),
    reversesUsageId: uuid.nullable(),
  }),
  // S33-01b (Q-102, Q-106): sessions turned into granted balance, and the undo. The reason stays on
  // the usage row; `grantId` is null when the sessions were worth 0.
  'customer.package_converted': define('customer_package', BY_USER, REQUIRED, {
    customerId: uuid,
    branchId: uuid,
    itemId: uuid,
    usageId: uuid,
    sessions: z.int().min(1).max(100),
    valuePerSessionVnd: z.int().min(0),
    amountVnd: z.int().min(0),
    grantId: uuid.nullable(),
  }),
  'customer.package_conversion_reversed': define('customer_package', BY_USER, REQUIRED, {
    customerId: uuid,
    itemId: uuid,
    usageId: uuid,
    reversesUsageId: uuid,
    sessions: z.int().min(1).max(100),
    grantId: uuid.nullable(),
  }),
  // S31-04: the daily job closed an overdue package; counts only.
  'customer.package_expired': define('customer_package', [systemActor], REQUIRED, {
    customerId: uuid,
    itemCount: count,
    expiredSessions: count,
  }),
  'customer.package_auto_used': define('customer_package', [systemActor], REQUIRED, {
    appointmentId: uuid,
    customerId: uuid,
    itemId: uuid,
    usageId: uuid,
    completed: flag,
  }),
  // S3-10d: field names and fixed codes only, never a name, address, birth date or custom value.
  // `fields`: the columns that changed, in a fixed order; tier/stage only when they changed.
  'customer.created': define('customer', BY_USER, REQUIRED, {
    source: z.enum(['manual', 'import']),
    // S15-06 (ADR 0003 M19): new rows carry no branch; optional so older rows stay readable.
    primaryBranchId: uuid.optional(),
    withPhone: flag,
  }),
  'customer.updated': define('customer', BY_USER, REQUIRED, {
    fields: z.array(customerColumn).min(1).max(8).refine(distinct),
    customFieldKeys: z.array(code).max(30).refine(distinct),
    tier: z.enum(CUSTOMER_TIERS),
    stage: z.enum(CUSTOMER_STAGES),
  }),
  // S34-02: ids and closed codes only, never the phone, the uid or the globalId.
  'customer.zalo_link': define('channel_account', BY_USER, REQUIRED, {
    customerId: uuid.optional(),
    outcome: z.enum(['linked', 'conflict']),
    via: z.enum(['phone', 'zalo_uid', 'global_id', 'created']).optional(),
    phoneAdded: flag.optional(),
    uidAdded: flag.optional(),
    globalIdAdded: flag.optional(),
  }),
  'customer.zalo_lookup': define('channel_account', BY_USER, REQUIRED, {
    customerId: uuid.optional(),
    outcome: z.enum([
      'found',
      'not_found',
      'blocked',
      'rate_limited',
      'not_connected',
      'failed',
      'system_account',
    ]),
    reused: flag,
  }),
  'booking_link.created': define('booking_link', BY_USER, REQUIRED, {
    conversationId: uuid,
    branchId: uuid,
    revokedLinkIds: z.array(uuid).max(3),
  }),
  'appointment.created': define('appointment', [userActor, anonymousActor], REQUIRED, {
    source: z.enum(['staff', 'booking_link']),
  }),
  // S30-02a: an appointment made at the counter; the chosen package line, if any, by id only.
  'appointment.walk_in_created': define('appointment', BY_USER, REQUIRED, {
    finish: z.enum(['start', 'complete']),
    customerPackageItemId: uuid.optional(),
  }),
  'appointment.status_changed': define(
    'appointment',
    [userActor, systemActor, anonymousActor, customerActor],
    REQUIRED,
    {
      from: z.enum(APPOINTMENT_STATUSES),
      to: z.enum(APPOINTMENT_STATUSES),
      reasonCode: z
        .enum([
          'customer_request',
          'unavailable',
          'other',
          'proposal_expired',
          'appointment_expired',
          'appointment_auto_no_show',
        ])
        .optional(),
      fieldCodes: z
        .array(z.enum(['performer', 'resource']))
        .min(1)
        .max(2)
        .refine(distinct)
        .optional(),
    },
  ),
  // S12-01b: a portal customer requested an appointment (the link-token twin is appointment.created).
  'appointment.requested': define('appointment', [customerActor], REQUIRED, {
    source: z.literal('customer_app'),
  }),
  'appointment.updated': define('appointment', BY_USER, REQUIRED, {
    fieldCodes: z
      .array(z.enum(['starts_at', 'performer', 'resource', 'internal_note']))
      .min(1)
      .max(4)
      .refine(distinct),
  }),
  // S18-02b: staff booked over another appointment; ids and codes only (no note, name or phone).
  'appointment.overlap_override': define('appointment', BY_USER, REQUIRED, {
    route: z.enum(['create', 'update', 'confirm']),
    reasonCode: z.enum(OVERLAP_OVERRIDE_REASON_CODES),
    conflictAppointmentIds: uuids,
  }),
  'appointment.acknowledged': define('appointment', BY_USER, REQUIRED),
  'appointment_reminder.queued': define('appointment', [systemActor], REQUIRED, {
    kind: z.enum(REMINDER_KINDS),
    reminderId: uuid,
  }),
  'appointment_reminder.skipped': define('appointment', [systemActor], REQUIRED, {
    kind: z.enum(REMINDER_KINDS),
    reminderId: uuid,
    reasonCode: z.enum([
      'kind_disabled',
      'not_confirmed',
      'due_passed',
      'too_late',
      'outside_window',
      'rescheduled',
      'no_conversation',
      'channel_removed',
      'opted_out',
    ]),
  }),
  'campaign.created': define('campaign', BY_USER, REQUIRED, campaignFields),
  'campaign.approved': define('campaign', BY_USER, REQUIRED),
  // The system stops a campaign itself when its error rate passes the threshold (invariant 6).
  'campaign.stopped': define('campaign', [userActor, systemActor], REQUIRED, {
    reason: z.enum(['manual', 'error_rate', 'completed', 'channel_down', 'tenant_suspended']),
  }),
  'campaign.config_changed': define('campaign', BY_USER, REQUIRED, campaignFields),
  // S6-08b: status transitions by a user; the history row holds from/to, the audit only the act.
  'campaign.submitted': define('campaign', BY_USER, REQUIRED),
  'campaign.paused': define('campaign', BY_USER, REQUIRED),
  'campaign.cancelled': define('campaign', BY_USER, REQUIRED),
  // S6-08c: the rejection reason stays in campaigns.rejection_reason, never in the audit.
  'campaign.rejected': define('campaign', BY_USER, REQUIRED),
  'campaign.resumed': define('campaign', BY_USER, REQUIRED, {
    from: z.enum(['paused', 'auto_paused']),
  }),
  'notification_settings.changed': define('user', BY_USER, REQUIRED, {
    settingKeys: z
      .array(z.enum(['push_enabled', 'kinds_disabled', 'quiet_hours']))
      .min(1)
      .max(3)
      .refine(distinct),
  }),
  // objectId: the tenant itself.
  'tenant.settings_changed': define('tenant', BY_USER, REQUIRED, {
    lockScreenPrivacy: flag,
    // S3-16a: tenant chat SLA threshold in minutes (null = off), before/after.
    slaMinutes: z.int().min(SLA_MINUTES_MIN).max(SLA_MINUTES_MAX).nullable(),
    // S3-12b: the consent text version label, a restricted pattern (never the text), before/after.
    consentTextVersion: z.string().regex(CONSENT_TEXT_VERSION_PATTERN).nullable(),
    publicEnabled: flag,
    reminder_24h: flag,
    reminder_2h: flag,
    templateKeys: z
      .array(z.enum(BOOKING_MESSAGE_KEYS))
      .max(BOOKING_MESSAGE_KEYS.length)
      .refine(distinct),
    autoApproveBookings: flag,
    displayName: changed,
    settingKeys: z.array(code).max(MAX_LIST),
    // Closed enums so a disabled login second factor can be reconstructed (invariant 8).
    login_otp_from: z.enum(['off', 'on']),
    login_otp_to: z.enum(['off', 'on']),
  }),
});

export type AuditAction = keyof typeof AUDIT_ACTIONS;
export const AUDIT_ACTION_NAMES = Object.freeze(
  Object.keys(AUDIT_ACTIONS),
) as readonly AuditAction[];

const DEVICES = ['desktop', 'mobile', 'tablet', 'other'] as const;
/** Request context: stored on the audit row only, never put in the outbox payload. */
export interface AuditContext {
  ip?: string;
  device?: (typeof DEVICES)[number];
  /** As the API accepts it (X-Request-Id): the logger's own validator. */
  requestId?: string;
}

const entrySchemaOf = <N extends string, D extends ReturnType<typeof define>>(action: N, d: D) => {
  const fields = d.fields as D['fields'];
  const values = z.strictObject(fields).partial().optional();
  return z.strictObject({
    action: z.literal(action),
    actor: z.union(d.actors as D['actors']),
    objectId: d.objectId as D['objectId'],
    before: values,
    after: values,
    context: z.custom<AuditContext>(() => true).optional(), // parsed leniently by contextOf
  });
};
type EntrySchemas = {
  [N in AuditAction]: ReturnType<typeof entrySchemaOf<N, (typeof AUDIT_ACTIONS)[N]>>;
};
/** One entry per action: action, actor kinds, objectId and fields checked at compile time. */
export type AuditEntryOf<N extends AuditAction> = z.input<EntrySchemas[N]>;
export type AuditEntry = { [N in AuditAction]: AuditEntryOf<N> }[AuditAction];

// Built once per action: strict objects reject unknown fields at every level.
const entrySchemas = new Map<string, z.ZodType>(
  Object.entries(AUDIT_ACTIONS).map(([action, d]) => [action, entrySchemaOf(action, d)]),
);

/** The validated entry, every CHANGED field already replaced by AUDIT_CHANGED (JSON-safe). */
export interface SanitizedAuditEntry {
  action: AuditAction;
  objectType: string;
  actor: { kind: AuditActor['kind']; id: string | null };
  objectId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  context: { ip: string | null; device: string | null; requestId: string | null };
}

const MESSAGES = {
  AUDIT_ENTRY_INVALID: 'the audit entry does not match the audit event contract',
  AUDIT_DB_FAILED: 'writing the audit event failed',
  PLATFORM_AUDIT_CONTEXT:
    'the platform audit must be written in a tenant-free platform transaction',
} as const;

/**
 * Stable `code`, plus the SQLSTATE when the write failed. The message is fixed: it never holds the
 * entry, SQL or parameters, and no cause (Zod issues, driver error) is kept.
 */
export class AuditError extends Error {
  override readonly name = 'AuditError';
  constructor(
    readonly code: keyof typeof MESSAGES,
    readonly sqlState?: string,
  ) {
    super(MESSAGES[code]);
  }
}

const ip = z.union([z.ipv4(), z.ipv6()]);
/** A valid IP, else null. IPv4-mapped IPv6 (dual-stack) becomes IPv4; an IPv6 zone is stripped. */
function ipOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const zoned = /^([0-9a-f:.]+)%[\w.-]{1,64}$/i.exec(value)?.[1];
  const bare = zoned ?? value;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare)?.[1];
  if (mapped) return z.ipv4().safeParse(mapped).success ? mapped : null;
  return (zoned ? z.ipv6() : ip).safeParse(bare).success ? bare : null;
}

/** Keeps each well-formed context field and drops the rest: metadata never fails an audit. */
// Also the platform audit's (modules/platform/audit), which stores no device.
export function contextOf(raw: unknown): SanitizedAuditEntry['context'] {
  const c = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const { device, requestId } = c;
  return {
    ip: ipOf(c.ip),
    device: (DEVICES as readonly unknown[]).includes(device) ? (device as string) : null,
    requestId: isValidRequestId(requestId) ? requestId : null,
  };
}

/** Sensitive boxes become the marker; nothing is revealed or coerced. */
const mask = (values: Record<string, unknown> | undefined) =>
  values === undefined
    ? null
    : Object.fromEntries(
        Object.entries(values).map(([k, v]) => [k, Sensitive.is(v) ? AUDIT_CHANGED : v]),
      );

/** Who may revoke a session for each reason (auth.session_revoked). */
const SESSION_REVOKER: Readonly<
  Record<(typeof SESSION_REVOKE_REASONS)[number], 'user' | 'system'>
> = {
  self: 'user',
  manager: 'user',
  user_disabled: 'user',
  password_changed: 'system',
  refresh_reuse: 'system',
  tenant_suspended: 'system',
};
/** No user is known for these failed logins: no user id (and no identifier kind for a malformed
 * one, which is neither a phone nor an email). The login service uses this same list. */
export const ANONYMOUS_LOGIN_FAILURES: readonly string[] = Object.freeze([
  'unknown_user',
  'malformed_identifier',
  'tenant_suspended',
  'rate_limited',
]);
const ANONYMOUS_REASONS = new Set<unknown>(ANONYMOUS_LOGIN_FAILURES);

/** Cross-field rules a per-field schema cannot state. */
function contradicts(d: {
  action: string;
  actor: { kind: string; id?: string };
  objectId?: string;
  after?: {
    reason?: unknown;
    identifierKind?: unknown;
    action?: unknown;
    kind?: unknown;
    identityId?: unknown;
    previousIdentityId?: unknown;
    customerId?: unknown;
    purpose?: unknown;
    source?: unknown;
    origin?: unknown;
    conversationId?: unknown;
    confirmedBy?: unknown;
    from?: unknown;
    to?: unknown;
  };
}): boolean {
  if (d.actor.kind === 'customer') {
    // A customer revokes sessions only by resetting their own password (S11-03a).
    if (d.action.startsWith('portal.'))
      return d.action === 'portal.sessions_revoked' && d.after?.reason !== 'password_reset';
    // S12-01b: a portal customer requests an appointment and accepts a proposal, nothing else.
    if (d.action === 'appointment.requested') return d.after?.source !== 'customer_app';
    if (d.action === 'appointment.status_changed')
      return d.after?.from !== 'proposed' || d.after?.to !== 'confirmed';
    if (d.action === 'customer.consent_granted' || d.action === 'customer.consent_withdrawn')
      return d.objectId !== d.actor.id;
    return d.action !== 'customer.clinical_viewed' || d.objectId !== d.actor.id;
  }
  if (d.action === 'portal.sessions_revoked' && d.after?.reason === 'password_reset') return true;
  if (d.action === 'inventory.product_price_changed' && d.after !== undefined)
    return !Object.hasOwn(d.after, 'fromVnd') || !Object.hasOwn(d.after, 'toVnd');
  if (d.action === 'portal.code_revealed') return d.after?.customerId === undefined;
  if (d.action === 'portal.code_issued') {
    const a = d.after;
    return (
      a?.purpose === undefined ||
      a.source === undefined ||
      a.customerId === undefined ||
      a.origin === undefined ||
      (a.origin === 'conversation' &&
        (a.conversationId === undefined || a.confirmedBy === undefined))
    );
  }
  if (d.action === 'appointment.status_changed' && d.actor.kind === 'anonymous')
    return d.after?.to !== 'confirmed';
  if (d.action === 'appointment.created' && d.actor.kind === 'anonymous')
    return d.after?.source !== 'booking_link';
  if (d.action === 'customer.identity_changed') {
    const a = d.after;
    return (
      a?.action === undefined ||
      a.kind === undefined ||
      a.identityId === undefined ||
      (a.action === 'changed') !== (a.previousIdentityId !== undefined)
    );
  }
  // A revoke without its location (null = chain-wide) could not be told apart from another one.
  if (d.action === 'user_role.assigned' || d.action === 'user_role.revoked')
    return d.after === undefined || !Object.hasOwn(d.after, 'branchId');
  const reason = d.after?.reason;
  if (d.action === 'auth.login_failed') {
    if (ANONYMOUS_REASONS.has(reason) && d.objectId !== undefined) return true;
    return reason === 'malformed_identifier' && d.after?.identifierKind !== undefined;
  }
  if (d.action === 'auth.session_revoked') {
    const revoker = Object.hasOwn(SESSION_REVOKER, reason as string)
      ? SESSION_REVOKER[reason as keyof typeof SESSION_REVOKER]
      : undefined;
    return revoker === undefined || revoker !== d.actor.kind;
  }
  return false;
}

/** Validates an entry against its action's contract; throws AUDIT_ENTRY_INVALID otherwise. */
export function sanitizeAuditEntry(entry: unknown): SanitizedAuditEntry {
  const action = (entry as { action?: unknown } | null | undefined)?.action;
  const schema =
    typeof action === 'string' && Object.hasOwn(AUDIT_ACTIONS, action)
      ? entrySchemas.get(action)
      : undefined;
  const parsed = schema?.safeParse(entry);
  if (!parsed?.success) throw new AuditError('AUDIT_ENTRY_INVALID');
  const data = parsed.data as {
    action: AuditAction;
    actor: { kind: AuditActor['kind']; id?: string };
    objectId?: string;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    context?: unknown;
  };
  if (contradicts(data)) throw new AuditError('AUDIT_ENTRY_INVALID');
  return {
    action: data.action,
    objectType: AUDIT_ACTIONS[data.action].objectType,
    actor: { kind: data.actor.kind, id: data.actor.id ?? null },
    objectId: data.objectId ?? null,
    before: mask(data.before),
    after: mask(data.after),
    context: contextOf(data.context),
  };
}
