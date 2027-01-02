// The reviewed database safety contract (CLAUDE.md invariants 1, 3 and 8): runtime roles, the
// exact privileges each may hold, and the reasoned exception lists. One source for the catalog
// validator (db-catalog-validator.ts), its live test (test/db/rls-safety.test.ts), the rollback
// fixtures (db-catalog-fixtures.ts) and the migration test. No Vitest import: the fixtures run it
// under plain Node (type stripping), so imports here carry their .ts extension.

export type Names = Readonly<Record<string, string>>;

export const APP_ROLE = 'spa_app';
export const RELAY_ROLE = 'spa_relay';
/** Super Admin (S1-03, CLAUDE.md invariant 1 exception 3): provisioned by 010-roles.sh. */
export const PLATFORM_ROLE = 'spa_platform';
/** Zalo gateway (S2-07a, Q-21 (a)): provisioned by 010-roles.sh, tenant reads under RLS. */
export const GATEWAY_ROLE = 'spa_gateway';

/** Login roles the application runs as: every check applies to each one present. */
export const RUNTIME_ROLES: readonly { name: string; required: boolean }[] = [
  { name: APP_ROLE, required: true },
  { name: RELAY_ROLE, required: true },
  { name: PLATFORM_ROLE, required: true },
  { name: GATEWAY_ROLE, required: true },
];

export const ALL_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
export type Privilege = (typeof ALL_PRIVILEGES)[number];
/** Privileges PostgreSQL can grant per column. */
export const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] as const;
export type ColumnPrivilege = (typeof COLUMN_PRIVILEGES)[number];
/** Never granted to a runtime role: TRUNCATE bypasses RLS; REFERENCES and TRIGGER are DDL-ish. */
export const FORBIDDEN_PRIVILEGES: ReadonlySet<string> = new Set([
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
]);
export const COMMANDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
export type Command = (typeof COMMANDS)[number];

/** What one role may hold on one relation: table-level privileges, and per-column ones. */
export interface TableContract {
  table?: readonly Privilege[];
  columns?: Readonly<Partial<Record<ColumnPrivilege, readonly string[]>>>;
}
/** role -> `schema.table` -> privileges. Deny by default: anything else held is a violation. */
export type PrivilegeContract = Readonly<Record<string, Readonly<Record<string, TableContract>>>>;

const CRUD: readonly Privilege[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
// Rewrap only (owner decisions 20/10 on #39 and 1(a) on #79): no DELETE, no key identity change.
const rewrap = (wrapped: string) => ['master_key_kcv', 'master_key_version', 'updated_at', wrapped];

/**
 * Effective privileges (direct, through PUBLIC or a membership) of each runtime role, exactly:
 * an extra privilege, a table-wide grant where only columns are allowed, a grant option, or a
 * listed privilege that is missing all fail. Partitions inherit nothing: access goes through the
 * partitioned parent.
 */
export const PRIVILEGE_CONTRACT: PrivilegeContract = {
  [APP_ROLE]: {
    // S2-03, migration 0032: session_enc never for spa_app; spa_gateway only (0037, S2-07a).
    // Status events are server-stamped and append-only.
    'public.channel_accounts': {
      columns: {
        SELECT: [
          'branch_id',
          'close_code',
          'created_at',
          'created_by',
          'desired_state',
          'display_name',
          'id',
          'kind',
          'last_connected_at',
          'last_event_at',
          'last_probe_at',
          'last_status_at',
          'lifecycle',
          'removed_at',
          'self_uid',
          'send_limits',
          'session_key_version',
          'session_state',
          'status_changed_at',
          'status_reason',
          'tenant_id',
          'updated_at',
        ],
        INSERT: ['branch_id', 'created_by', 'id', 'kind', 'tenant_id'],
        UPDATE: [
          'close_code',
          'desired_state',
          'last_connected_at',
          'last_event_at',
          'last_probe_at',
          'last_status_at',
          'lifecycle',
          'removed_at',
          'session_state',
          'status_changed_at',
          'status_reason',
          'updated_at',
        ],
      },
    },
    'public.channel_account_status_events': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'at',
          'channel_account_id',
          'close_code',
          'from_state',
          'id',
          'reason',
          'tenant_id',
          'to_state',
        ],
      },
    },
    // S15-02a, 0092 (ADR 0003 M1)
    'public.channel_account_branches': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['is_default', 'updated_at'] },
    },

    // S2-05a, migration 0034: append-only; created_at is server-stamped.
    // Rows are removed only by dropping expired partitions in S2-10.
    'public.channel_events_raw': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'channel_account_id',
          'event_type',
          'external_event_id',
          'id',
          'payload',
          'stream_at',
          'stream_id',
          'tenant_id',
        ],
      },
    },

    // S2-05c, migration 0036: processing updates only; no DELETE.
    // Triggers (exact catalog asserted by attachments.test.sql): no_truncate:refuse_truncate(),
    // media_final:attachments_final() (SECURITY INVOKER, search_path=pg_catalog; no exception).
    // Stored status/key/time and a non-null thumbnail are final; retry advances attempts.
    'public.attachments': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'attempts',
          'duration_ms',
          'error_code',
          'height',
          'mime_type',
          'size_bytes',
          'source_url',
          'status',
          'storage_key',
          'stored_at',
          'thumbnail_key',
          'updated_at',
          'width',
        ],
      },
    },

    // S2-05b, migration 0035: no DELETE; origin/text/sent_at never updatable.
    'public.messages': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'cli_msg_id',
          'merged_into_id',
          'merged_into_sent_at',
          'provider_ts',
          'recalled_at',
          'send_attempts',
          'send_error',
          'send_sdk_code',
          'send_status',
          'updated_at',
          'zalo_msg_id',
        ],
      },
    },
    'public.message_keys': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['message_id', 'message_sent_at', 'pending_recall_at', 'updated_at'] },
    },

    // S2-04, migration 0033: tenant-scoped customer and conversation data.
    'public.customers': {
      table: ['SELECT', 'INSERT'],
      // S3-03a, migration 0044: profile, merge and optimistic-lock columns; never generated name_fold; source only via 0101 (zalo_sync -> zalo|booking, trigger source_guard).
      columns: {
        UPDATE: [
          'address',
          'birth_date',
          'custom_fields',
          'customer_code',
          'display_name',
          'full_name',
          'gender',
          'merged_at',
          'merged_into_id',
          'nickname', // S29-01, migration 0123: synced Zalo alias
          'provisional', // S15-14a, migration 0098 (ADR 0003 M15)
          'source', // S15-22b, migration 0101: zalo_sync -> zalo|booking only
          'stage',
          'tier',
          'updated_at',
          'version',
        ],
      },
    },
    // Generated phone_tail has no UPDATE grant. DELETE only phone rows (delete_guard);
    // customer_id only follows merged_into_id (customer_follows_merge).
    'public.customer_identities': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['customer_id', 'display_name', 'updated_at'] },
    },
    'public.customer_merges': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'actor_kind', // S15-14a, migration 0098: system merges by Zalo globalId
          'actor_user_id',
          'id',
          'kept_customer_id',
          'merged_customer_id',
          'moved',
          'tenant_id',
        ],
      },
    },
    // S3-02a, migration 0042: auto-assign and manager transfer = DELETE + INSERT; never UPDATE.
    'public.customer_assignees': { table: ['SELECT', 'INSERT', 'DELETE'] },
    'public.conversations': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'awaiting_reply_since',
          'customer_id', // Only follows a merge, enforced by customer_follows_merge.
          'last_inbound_at',
          'last_message_at',
          'last_message_direction',
          'last_message_id',
          'last_message_preview',
          'sla_notified_since',
          'status',
          'status_at',
          'title',
          'updated_at',
        ],
      },
    },
    'public.conversation_reads': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['last_read_at', 'updated_at'] },
    },

    // S3-02a, migration 0042: append-only events, server-stamped created_at.
    'public.customer_assignee_events': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'action',
          'actor_user_id',
          'conversation_id',
          'customer_id',
          'id',
          'kind',
          'source',
          'tenant_id',
          'user_id',
        ],
      },
    },
    'public.conversation_response_events': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'branch_id',
          'conversation_id',
          'id',
          'inbound_at',
          'origin',
          'responded_at',
          'responder_user_id',
          'response_seconds',
          'tenant_id',
        ],
      },
    },

    // S3-04a, migration 0046: append-only, no UPDATE or DELETE (CLAUDE.md invariants 7, 8).
    'public.consents': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'branch_id',
          'customer_id',
          'id',
          'kind',
          'method',
          'recorded_by',
          'status',
          'tenant_id',
          'text_version',
        ],
      },
    },
    'public.customer_clinical_notes': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'appointment_id',
          'author_user_id',
          'body_enc',
          'branch_id',
          'customer_id',
          'id',
          'key_version',
          'kind',
          'tenant_id',
        ],
      },
    },
    // S3-05a, migration 0048: device subscriptions (endpoint and keys as envelopes; endpoint_bidx
    // is the immutable upsert key) and per-user notification settings (no DELETE).
    'public.push_subscriptions': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: {
        UPDATE: [
          'auth_enc',
          'device_label',
          'endpoint_enc',
          'failure_count',
          'key_version',
          'last_failure_at',
          'last_success_at',
          'p256dh_enc',
          'platform',
          'session_id',
          'updated_at',
          'user_id',
        ],
      },
    },
    'public.user_notification_settings': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'kinds_disabled',
          'push_enabled',
          'quiet_enabled',
          'quiet_end',
          'quiet_mode',
          'quiet_start',
          'updated_at',
        ],
      },
    },
    // S3-04b, migration 0047: encrypted clinical profile (no DELETE), photo metadata (no UPDATE).
    'public.customer_clinical_profiles': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'allergies_enc',
          'contraindications_enc',
          'customer_id',
          'id',
          'key_version',
          'skin_condition_enc',
          'tenant_id',
          'updated_by',
        ],
        UPDATE: [
          'allergies_enc',
          'contraindications_enc',
          'key_version',
          'skin_condition_enc',
          'updated_at',
          'updated_by',
          'version',
        ],
      },
    },
    'public.customer_clinical_photos': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: [
          'appointment_id', // S13-03a, migration 0109
          'customer_id',
          'id',
          'kind',
          'mime_type',
          'size_bytes',
          'storage_key',
          'taken_on',
          'tenant_id',
          'uploaded_by',
        ],
      },
    },

    // S3-03b, migration 0045.
    'public.customer_tag_defs': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['archived_at', 'color', 'name', 'updated_at'] },
    },
    'public.customer_tags': { table: ['SELECT', 'INSERT', 'DELETE'] },
    'public.customer_field_defs': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['archived_at', 'label', 'options', 'sort_order', 'updated_at', 'version'],
      },
    },
    'public.customer_notes': {
      table: ['SELECT'],
      columns: {
        INSERT: ['author_user_id', 'body', 'customer_id', 'id', 'tenant_id'],
        UPDATE: ['deleted_at', 'updated_at'],
      },
    },
    // S3-11a, migration 0050: append-only, server-stamped created_at; only the blind index.
    'public.customer_phone_claims': {
      table: ['SELECT'],
      columns: { INSERT: ['created_by', 'customer_id', 'tenant_id', 'value_bidx'] },
    },
    // S15-09a, migration 0096: only lookup/reconciliation state may change.
    'public.zalo_profile_lookups': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['attempts', 'last_error', 'next_attempt_at', 'status', 'updated_at'],
      },
    },
    'public.customer_identity_conflicts': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['resolved_at', 'resolved_by', 'status', 'updated_at'] },
    },
    // S15-14a, migration 0098 (ADR 0003 M13): no DELETE; customer_id only follows a merge.
    'public.customer_global_ids': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['customer_id', 'updated_at'] },
    },
    // S15-15a, migration 0099: API owns the customer link and owner's exclusion only.
    'public.channel_contacts': {
      table: ['SELECT'],
      columns: {
        UPDATE: [
          'alias_synced_at',
          'customer_id',
          'excluded_at',
          'excluded_by_user_id',
          'phone_synced_at',
          'updated_at',
        ],
      },
    },
    // S26-01a, migration 0118: API (S26-02) owns the fetch state; no DELETE.
    'public.channel_avatars': {
      table: ['SELECT'],
      columns: {
        INSERT: ['channel_account_id', 'external_id', 'id', 'kind', 'source_url', 'tenant_id'],
        UPDATE: [
          'attempts',
          'fetched_at',
          'last_error',
          'mime_type',
          'next_attempt_at',
          'source_url',
          'status',
          'storage_key',
          'updated_at',
        ],
      },
    },
    // S4-02a, migration 0052: no DELETE (archive a service or resource, disable a branch service).
    'public.services': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'archived_at',
          'category',
          'cleanup_minutes',
          'description',
          'duration_minutes',
          'image_key',
          'name',
          'price_vnd',
          'requires_doctor',
          'resource_kind',
          'sort_order',
          'status',
          'updated_at',
          // S4-05b, migration 0059: optimistic lock.
          'version',
        ],
      },
    },
    'public.branch_services': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['cleanup_minutes', 'duration_minutes', 'enabled', 'updated_at'] },
    },
    'public.resources': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['archived_at', 'capacity', 'kind', 'name', 'status', 'updated_at', 'version'],
      },
    },
    // S4-02a2, migration 0053: DELETE on opening hours and closures only; never auto_approve.
    'public.branch_opening_hours': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['closes_at', 'updated_at'] },
    },
    'public.branch_closures': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['reason', 'updated_at'] },
    },
    'public.branch_booking_settings': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'max_advance_days',
          'min_lead_minutes',
          'slot_step_minutes',
          'updated_at',
          'use_shifts',
          'version',
        ],
      },
    },
    // S4-02b, migration 0054: no DELETE of a performer (set inactive), no UPDATE of a skill.
    // Doctor-only triggers (SECURITY INVOKER, search_path=pg_catalog; no exception).
    'public.branch_performers': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['is_doctor', 'status', 'updated_at'] },
    },
    'public.staff_skills': { table: ['SELECT', 'INSERT', 'DELETE'] },
    // S5-02a, migration 0061: archive templates; replace segments by deleting and inserting.
    'public.shift_templates': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['name', 'status', 'updated_at', 'version'] },
    },
    'public.shift_template_segments': { table: ['SELECT', 'INSERT', 'DELETE'] },
    'public.shifts': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['ends_at', 'starts_at', 'updated_at', 'version'] },
    },
    // S16-04a, migration 0089: no DELETE.
    'public.staff_weekly_schedules': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['template_id', 'updated_at', 'version'] },
    },
    // S5-03a, migration 0063: no DELETE; request state only is mutable, histories are append-only.
    'public.time_off_requests': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['decided_at', 'decided_by', 'decision_reason', 'status', 'updated_at', 'version'],
      },
    },
    'public.shift_swap_requests': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['decided_at', 'decided_by', 'decision_reason', 'status', 'updated_at', 'version'],
      },
    },
    'public.time_off_request_history': {
      table: ['SELECT'],
      columns: {
        INSERT: ['actor_user_id', 'from_status', 'id', 'request_id', 'tenant_id', 'to_status'],
      },
    },
    'public.shift_swap_request_history': {
      table: ['SELECT'],
      columns: {
        INSERT: ['actor_user_id', 'from_status', 'id', 'request_id', 'tenant_id', 'to_status'],
      },
    },
    // S6-02a, migration 0066: current opt-out state (no DELETE) and its append-only history.
    'public.opt_outs': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'changed_at',
          'changed_by',
          'source',
          'source_message_id',
          'source_message_sent_at',
          'status',
          'updated_at',
        ],
      },
    },
    'public.opt_out_events': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'action',
          'actor_user_id',
          'customer_id',
          'id',
          'reason_code',
          'source',
          'source_message_id',
          'source_message_sent_at',
          'tenant_id',
        ],
      },
    },
    // S6-03a, migration 0067: no DELETE (archive/cancel instead); segments never change branch or
    // creator; campaigns never change branch, sending account, kind or creator (identity_final).
    'public.segments': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'archived_at',
          'filter',
          'filter_version',
          'name',
          'status',
          'updated_at',
          'version',
        ],
      },
    },
    'public.campaigns': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'approved_at',
          'approved_by',
          'cancelled_at',
          'completed_at',
          'edited_since_approval',
          'ends_at',
          'filter_snapshot',
          'filter_version',
          'image_height',
          'image_key',
          'image_mime',
          'image_size',
          'image_width',
          'include_open_conversations',
          'include_recent_contacts',
          'last_tick_at',
          'link_origin',
          'lookup_unknown',
          'message_first',
          'name',
          'pause_reason',
          'paused_at',
          'paused_by',
          'rejection_reason',
          'rules_snapshot',
          'segment_baseline_at',
          'segment_id',
          'starts_at',
          'status',
          'steps',
          'template',
          'trigger',
          'updated_at',
          'version',
        ],
      },
    },
    // S8-03a, migration 0079: catalog edits only; product kind/creator and unit rows are immutable.
    'public.products': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'archived_at',
          'base_unit',
          'category',
          'code',
          'image_key',
          'name',
          'sale_price_vnd',
          'status',
          'updated_at',
          'version',
        ],
      },
    },
    'public.product_units': { table: ['SELECT', 'INSERT', 'DELETE'] },
    'public.suppliers': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'archived_at',
          'contact_name',
          'email',
          'name',
          'note',
          'phone_e164',
          'status',
          'updated_at',
          'version',
        ],
      },
    },
    // S8-03b, migration 0080: warehouse and settings metadata edits; branch assignment and norm rows stay fixed.
    'public.warehouses': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['archived_at', 'is_default', 'name', 'status', 'updated_at', 'version'],
      },
    },
    'public.service_material_norm_sets': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: ['updated_at', 'updated_by', 'version'] },
    },
    'public.service_material_norms': { table: ['SELECT', 'INSERT', 'DELETE'] },
    'public.inventory_settings': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'auto_deduct_enabled',
          'auto_deduct_enabled_at',
          'expiry_alert_days',
          'require_second_approver',
          'updated_at',
          'updated_by',
          'version',
        ],
      },
    },
    'public.stock_min_levels': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['min_quantity', 'updated_at', 'updated_by', 'version'] },
    },
    // S8-04a, migration 0081: append-only stock records; created_at is server-stamped.
    'public.stock_documents': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'actor_kind',
          'appointment_id',
          'code',
          'created_by',
          'customer_order_id',
          'dest_warehouse_id',
          'id',
          'idempotency_key',
          'kind',
          'note',
          'reason_code',
          'request_hash',
          'reverses_document_id',
          'source',
          'tenant_id',
          'warehouse_id',
        ],
      },
    },
    'public.stock_auto_deduction_claims': {
      table: ['SELECT'],
      columns: { INSERT: ['appointment_id', 'tenant_id'] },
    },
    'public.stock_pending_issues': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'appointment_id',
          'id',
          'product_id',
          'reason_code',
          'shortage_quantity',
          'source_document_id',
          'tenant_id',
          'warehouse_id',
        ],
      },
    },
    'public.stock_pending_issue_resolutions': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'actor_user_id',
          'document_id',
          'id',
          'outcome',
          'pending_issue_id',
          'reason',
          'tenant_id',
        ],
      },
    },
    // S8-04b, migration 0082: append-only ledger lines; created_at is server-stamped. A CHECK
    // couples pending_issue_id to source=auto_retry so retries cannot bypass retry_key.
    'public.stock_movements': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'appointment_id',
          'counted_quantity',
          'created_by',
          'document_id',
          'entered_quantity',
          'entered_unit',
          'expiry_date',
          'id',
          'kind',
          'line_no',
          'lot_code',
          'pending_issue_id',
          'product_id',
          'purchase_order_line_id',
          'quantity',
          'reverses_movement_id',
          'source',
          'supplier_lot_code',
          'tenant_id',
          'unit_cost_vnd',
          'unit_factor',
          'warehouse_id',
        ],
      },
    },
    // S36-01a, migration 0152 (ringing_at: 0153): no DELETE; only the call state columns are
    // updatable; created_at is server-stamped.
    'public.calls': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'branch_id',
          'customer_id',
          'direction',
          'status',
          'staff_user_id',
          'ringing_at',
        ],
        UPDATE: ['status', 'staff_user_id', 'ringing_at', 'answered_at', 'ended_at', 'updated_at'],
      },
    },
    // S36-05a, migration 0153: no DELETE; only the end of the duty is updatable; created_at is
    // server-stamped.
    'public.call_duty': {
      table: ['SELECT'],
      columns: {
        INSERT: ['tenant_id', 'user_id', 'on_until'],
        UPDATE: ['on_until', 'updated_at'],
      },
    },
    // S19-01a, migration 0106: no DELETE; only the order state columns are updatable, items are
    // immutable and payments append-only; created_at is server-stamped.
    'public.customer_orders': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'customer_id',
          'branch_id',
          'created_by',
          'idempotency_key',
          'request_hash',
        ],
        UPDATE: ['status', 'cancel_reason', 'version', 'updated_at'],
      },
    },
    'public.customer_order_items': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'order_id',
          'kind',
          'service_id',
          'customer_package_id',
          'unit_price_vnd',
          'product_id',
          'quantity',
          'cost_total_vnd',
          'voucher_id',
          'voucher_name',
          'face_value_vnd',
          'valid_days',
        ],
      },
    },
    'public.customer_payments': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'customer_id',
          'order_id',
          'branch_id',
          'amount_vnd',
          'method',
          'kind',
          'reverses_payment_id',
          'reason',
          'actor_user_id',
          'grant_source',
          'expires_on',
          'grant_id',
          'order_item_id',
          'close_reason',
        ],
      },
    },
    // S33-02a, migration 0138: the append-only ledger of returned order lines; created_at is
    // server-stamped.
    'public.customer_order_returns': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'branch_id',
          'order_item_id',
          'quantity',
          'value_vnd',
          'handling',
          'grant_id',
          'reason',
          'idempotency_key',
          'request_hash',
          'line_no',
          'actor_user_id',
        ],
      },
    },
    // S13-01a, migration 0108: state columns of the package and the session count of a line are
    // updatable, lines are deletable (the guard freezes used packages), usages are append-only.
    // S31-03, migration 0133: kind and valid_days are insertable; only the catalogue updates valid_days.
    'public.customer_packages': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'customer_id',
          'title',
          'catalog_package_id',
          'branch_id',
          'expires_on',
          'reference_price_vnd',
          'internal_note',
          'created_by',
          'kind',
          'valid_days',
        ],
        UPDATE: [
          'title',
          'branch_id',
          'expires_on',
          'reference_price_vnd',
          'internal_note',
          'status',
          'cancel_reason',
          'version',
          'updated_at',
          // S31-06, migration 0136: markers of the 7-day and 1-day expiry reminders.
          'expiring_7_at',
          'expiring_1_at',
        ],
      },
    },
    'public.customer_package_items': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: ['id', 'tenant_id', 'package_id', 'service_id', 'sessions_included', 'price_vnd'],
        UPDATE: ['sessions_included', 'updated_at'],
      },
    },
    'public.customer_package_usages': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'package_id',
          'package_item_id',
          'kind',
          'appointment_id',
          'reverses_usage_id',
          'reason',
          'actor_user_id',
          'sessions',
          'grant_id',
        ],
      },
    },
    // S13-08a, migration 0111: the service package catalogue. Packages and imports have no DELETE; a
    // package's image_key, status and archived_at are updatable only, never insertable.
    'public.service_packages': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'name',
          'description',
          'reference_price_vnd',
          'sort_order',
          'created_by',
          'updated_by',
          'kind',
          'valid_days',
        ],
        UPDATE: [
          'name',
          'description',
          'image_key',
          'reference_price_vnd',
          'status',
          'archived_at',
          'sort_order',
          'version',
          'updated_by',
          'updated_at',
          'valid_days',
        ],
      },
    },
    // S32-04, migration 0131: the voucher catalogue. No DELETE; status and archived_at are updatable
    // only, never insertable.
    'public.vouchers': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'name',
          'face_value_vnd',
          'sale_price_vnd',
          'valid_days',
          'sort_order',
          'created_by',
          'updated_by',
        ],
        UPDATE: [
          'name',
          'face_value_vnd',
          'sale_price_vnd',
          'valid_days',
          'status',
          'archived_at',
          'sort_order',
          'version',
          'updated_by',
          'updated_at',
        ],
      },
    },
    'public.service_package_items': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: ['id', 'tenant_id', 'package_id', 'service_id', 'sessions_included'],
        UPDATE: ['sessions_included', 'updated_at'],
      },
    },
    'public.portal_packages': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'published',
          'public_description',
          'sort_order',
          'version',
          'updated_by',
          'updated_at',
        ],
      },
    },
    'public.portal_products': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'published',
          'public_description',
          'sort_order',
          'version',
          'updated_by',
          'updated_at',
        ],
      },
    },
    'public.service_package_imports': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'created_by',
          'file_key',
          'file_bytes',
          'row_count',
          'preview_valid',
          'preview_duplicate',
          'preview_invalid',
          'errors',
          'file_expires_at',
        ],
        UPDATE: [
          'confirmed_by',
          'confirmed_at',
          'status',
          'processed_rows',
          'created_count',
          'updated_count',
          'invalid_count',
          'errors',
          'failure_code',
          'file_deleted_at',
          'completed_at',
          'version',
          'updated_at',
        ],
      },
    },
    'public.product_imports': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'created_by',
          'file_key',
          'file_bytes',
          'content_sha256',
          'row_count',
          'preview',
          'errors',
          'file_expires_at',
        ],
        UPDATE: [
          'confirmed_by',
          'confirmed_at',
          'status',
          'processed_rows',
          'created_count',
          'updated_count',
          'document_count',
          'stock_line_count',
          'invalid_count',
          'errors',
          'file_deleted_at',
          'completed_at',
          'version',
          'updated_at',
        ],
      },
    },
    // S13-03a, migration 0109: session metrics and per-item visibility; no DELETE, and the customer,
    // appointment and item keys are never updatable.
    'public.customer_clinical_session_metrics': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'id',
          'tenant_id',
          'customer_id',
          'appointment_id',
          'metrics_enc',
          'key_version',
          'recorded_by',
          'updated_by',
        ],
        UPDATE: ['metrics_enc', 'key_version', 'version', 'updated_by', 'updated_at'],
      },
    },
    'public.customer_clinical_visibility': {
      table: ['SELECT'],
      columns: {
        INSERT: ['tenant_id', 'item_kind', 'item_id', 'customer_id', 'visibility', 'updated_by'],
        UPDATE: ['visibility', 'updated_by', 'updated_at'],
      },
    },
    // S8-04c, migration 0083: balance projection and lot metadata are readable only; movement triggers own all writes.
    'public.stock_lots': { table: ['SELECT'] },
    'public.stock_balances': { table: ['SELECT'] },
    // S11-02a, migration 0102: column-only grants, no DELETE; verified phone, terms and keys are
    // immutable, password_changed_at and the initial lockout state are server-owned.
    'public.customer_accounts': {
      table: [],
      columns: {
        SELECT: [
          'created_at',
          'customer_id',
          'id',
          'key_version',
          'phone_bidx',
          'phone_enc',
          'phone_verified_at',
          'tenant_id',
          'terms_accepted_at',
          'terms_version',
          'updated_at',
        ],
        INSERT: [
          'customer_id',
          'id',
          'key_version',
          'phone_bidx',
          'phone_enc',
          'phone_verified_at',
          'tenant_id',
          'terms_accepted_at',
          'terms_version',
        ],
        UPDATE: ['customer_id', 'updated_at'],
      },
    },
    'public.customer_credentials': {
      table: [],
      columns: {
        SELECT: [
          'created_at',
          'customer_account_id',
          'failed_count',
          'locked_until',
          'lockout_level',
          'password_changed_at',
          'password_hash',
          'tenant_id',
          'updated_at',
        ],
        INSERT: ['customer_account_id', 'password_hash', 'tenant_id'],
        UPDATE: ['failed_count', 'locked_until', 'lockout_level', 'password_hash', 'updated_at'],
      },
    },
    'public.customer_verification_codes': {
      table: ['DELETE'],
      columns: {
        SELECT: [
          'id',
          'tenant_id',
          'phone_enc',
          'phone_bidx',
          'key_version',
          'purpose',
          'source',
          'issued_by',
          'sender_channel_account_id',
          'lookup_uid',
          'lookup_global_id',
          'customer_account_id',
          'customer_id',
          'code_digest',
          'digest_key_version',
          'expires_at',
          'resend_after',
          'failed_count',
          'consumed_at',
          'invalidated_at',
          'created_at',
          'updated_at',
          'lookup_at',
          'code_enc',
        ],
        INSERT: [
          'id',
          'tenant_id',
          'phone_enc',
          'phone_bidx',
          'key_version',
          'purpose',
          'source',
          'issued_by',
          'sender_channel_account_id',
          'lookup_uid',
          'lookup_global_id',
          'customer_account_id',
          'customer_id',
          'code_digest',
          'digest_key_version',
          'expires_at',
          'resend_after',
          'lookup_at',
          'code_enc',
        ],
        UPDATE: ['failed_count', 'consumed_at', 'invalidated_at', 'code_enc', 'updated_at'],
      },
    },
    'public.customer_verification_tickets': {
      table: ['DELETE'],
      columns: {
        SELECT: [
          'id',
          'tenant_id',
          'verification_code_id',
          'purpose',
          'phone_bidx',
          'token_digest',
          'expires_at',
          'consumed_at',
          'invalidated_at',
          'created_at',
          'updated_at',
        ],
        INSERT: [
          'id',
          'tenant_id',
          'verification_code_id',
          'purpose',
          'phone_bidx',
          'token_digest',
          'expires_at',
        ],
        UPDATE: ['consumed_at', 'invalidated_at', 'updated_at'],
      },
    },
    'public.customer_sessions': {
      table: ['DELETE'],
      columns: {
        SELECT: [
          'id',
          'tenant_id',
          'customer_account_id',
          'token_digest',
          'expires_at',
          'last_seen_at',
          'revoked_at',
          'revoke_reason',
          'created_at',
          'updated_at',
        ],
        INSERT: ['id', 'tenant_id', 'customer_account_id', 'token_digest', 'expires_at'],
        UPDATE: ['last_seen_at', 'revoked_at', 'revoke_reason', 'updated_at'],
      },
    },
    'public.customer_push_subscriptions': {
      table: ['DELETE'],
      columns: {
        SELECT: [
          'id',
          'tenant_id',
          'customer_account_id',
          'customer_session_id',
          'endpoint_enc',
          'p256dh_enc',
          'auth_enc',
          'key_version',
          'endpoint_bidx',
          'last_seen_at',
          'created_at',
          'updated_at',
        ],
        INSERT: [
          'id',
          'tenant_id',
          'customer_account_id',
          'customer_session_id',
          'endpoint_enc',
          'p256dh_enc',
          'auth_enc',
          'key_version',
          'endpoint_bidx',
          'last_seen_at',
        ],
        UPDATE: [
          'endpoint_enc',
          'p256dh_enc',
          'auth_enc',
          'endpoint_bidx',
          'key_version',
          'last_seen_at',
          'updated_at',
        ],
      },
    },
    // S10-03a, migration 0087: column-only publication grants; identity/creation time are immutable.
    'public.portal_settings': {
      table: [],
      columns: {
        SELECT: [
          'clinical_default_notes_visible',
          'clinical_default_photos_visible',
          'consent_text_version',
          'cover_key',
          'created_at',
          'display_name',
          'enabled',
          'intro',
          'logo_key',
          'primary_color',
          'sender_channel_account_id',
          'show_prices',
          'tenant_id',
          'terms_version',
          'updated_at',
          'updated_by',
          'version',
          'visit_reminder_text',
        ],
        INSERT: [
          'clinical_default_notes_visible',
          'clinical_default_photos_visible',
          'consent_text_version',
          'cover_key',
          'created_at',
          'display_name',
          'enabled',
          'intro',
          'logo_key',
          'primary_color',
          'sender_channel_account_id',
          'show_prices',
          'tenant_id',
          'terms_version',
          'updated_at',
          'updated_by',
          'version',
          'visit_reminder_text',
        ],
        UPDATE: [
          'clinical_default_notes_visible',
          'clinical_default_photos_visible',
          'consent_text_version',
          'cover_key',
          'display_name',
          'enabled',
          'intro',
          'logo_key',
          'primary_color',
          'sender_channel_account_id',
          'show_prices',
          'terms_version',
          'updated_at',
          'updated_by',
          'version',
          'visit_reminder_text',
        ],
      },
    },
    'public.portal_branches': {
      table: [],
      columns: {
        SELECT: [
          'branch_id',
          'created_at',
          'public_phone_e164',
          'published',
          'sort_order',
          'tenant_id',
          'updated_at',
          'updated_by',
          'version',
          'zalo_url',
        ],
        INSERT: [
          'branch_id',
          'created_at',
          'public_phone_e164',
          'published',
          'sort_order',
          'tenant_id',
          'updated_at',
          'updated_by',
          'version',
          'zalo_url',
        ],
        UPDATE: [
          'public_phone_e164',
          'published',
          'sort_order',
          'updated_at',
          'updated_by',
          'version',
          'zalo_url',
        ],
      },
    },
    'public.portal_services': {
      table: [],
      columns: {
        SELECT: [
          'created_at',
          'public_description',
          'published',
          'service_id',
          'sort_order',
          'tenant_id',
          'updated_at',
          'updated_by',
          'version',
        ],
        INSERT: [
          'created_at',
          'public_description',
          'published',
          'service_id',
          'sort_order',
          'tenant_id',
          'updated_at',
          'updated_by',
          'version',
        ],
        UPDATE: [
          'public_description',
          'published',
          'sort_order',
          'updated_at',
          'updated_by',
          'version',
        ],
      },
    },
    // S8-05, migration 0084: order identity and scope are immutable; line keys stay fixed after insert.
    'public.purchase_orders': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'approved_at',
          'approved_by',
          'cancel_reason',
          'cancelled_at',
          'cancelled_by',
          'close_reason',
          'closed_short',
          'completed_at',
          'note',
          'status',
          'updated_at',
          'version',
        ],
      },
    },
    'public.purchase_order_lines': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: {
        UPDATE: [
          'ordered_entered_quantity',
          'ordered_quantity',
          'ordered_unit',
          'ordered_unit_factor',
          'received_quantity',
          'updated_at',
        ],
      },
    },
    // S7-03a, migration 0075: mutable enrollment state; identity/source columns are final.
    'public.campaign_enrollments': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['current_step', 'ended_at', 'status', 'stop_reason', 'updated_at', 'version'],
      },
    },
    // S6-03b, migration 0068: append-only campaign status history, created_at server-stamped.
    'public.campaign_status_history': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'actor_user_id',
          'campaign_id',
          'from_status',
          'id',
          'reason_code',
          'tenant_id',
          'to_status',
        ],
      },
    },
    // S6-04a / S7-03b, migrations 0069 / 0076: no DELETE; campaign, account, customer,
    // enrollment, step and due time fixed after INSERT; conversation may be attached later.
    'public.campaign_recipients': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'conversation_id',
          'decided_at',
          'lookup_at',
          'lookup_attempts',
          'message_id',
          'message_sent_at',
          'prior_message_id',
          'prior_message_sent_at',
          'prior_queued_at',
          'queued_at',
          'reason_code',
          'replied_at',
          'resend_count',
          'status',
          'updated_at',
        ],
      },
    },
    // S15-08a, migration 0097 (ADR 0003 M3/M11): the campaign's Zalo set is immutable after
    // creation (no UPDATE, no DELETE); trigger link_primary_account inserts the primary account.
    'public.campaign_channel_accounts': { table: ['SELECT', 'INSERT'] },
    // S7-02b, migration 0073: import/export snapshots and processing state only; no DELETE.
    'public.customer_imports': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'completed_at',
          'confirmed_at',
          'confirmed_by',
          'created_count',
          'duplicate_count',
          'errors',
          'failure_code',
          'file_deleted_at',
          'file_expires_at',
          'invalid_count',
          'lookup_account_id',
          'lookup_status',
          'processed_rows',
          'segment_id',
          'status',
          'updated_at',
          'version',
        ],
      },
    },
    // Match import, migration 0143: a row's decision and what it filled; no DELETE.
    'public.customer_import_rows': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'applied_at',
          'customer_id',
          'filled_fields',
          'found_global_id',
          'found_name',
          'found_uid',
          'hint_customer_id',
          'kept_fields',
          'lookup_at',
          'lookup_attempts',
          'matched_by',
          'outcome',
          'reason',
          'updated_at',
          'warning',
        ],
      },
    },
    'public.customer_exports': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'completed_at',
          'failure_code',
          'file_deleted_at',
          'file_expires_at',
          'file_key',
          'status',
          'updated_at',
          'version',
        ],
      },
    },
    // S4-03a, migration 0055: no DELETE of an appointment; keys, customer-supplied fields and
    // consent stay as written (keys_final). History is append-only, created_at server-stamped.
    'public.appointments': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'blocked_until',
          'customer_not_notified',
          'ends_at',
          'internal_note',
          'performer_ack_at',
          'performer_ack_by',
          'performer_user_id',
          'preferred_performer_user_id',
          'proposed_ends_at',
          'proposed_expires_at',
          'proposed_starts_at',
          'resource_id',
          'starts_at',
          'status',
          'updated_at',
          'version',
        ],
      },
    },
    // S5-03b, migration 0064: delivery metadata only, never the reminder key or due time.
    'public.appointment_reminders': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['outbound_message_id', 'reason_code', 'sent_at', 'status', 'updated_at'],
      },
    },
    'public.appointment_status_history': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'actor_kind',
          'actor_user_id',
          'appointment_id',
          'from_status',
          'id',
          'reason',
          'reason_code',
          'tenant_id',
          'to_status',
        ],
      },
    },
    // S4-03b, migration 0056: token digests only, no DELETE of a link (decision 38), revoked_at
    // kept once. Holds are temporary: DELETE of a released or expired row only (delete_guard).
    'public.booking_links': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'appointment_id',
          'branch_id',
          // S6-04b, migration 0070: set once at INSERT, never UPDATE.
          'campaign_id',
          'conversation_id',
          'created_by',
          'customer_id',
          'expires_at',
          'id',
          'purpose',
          'tenant_id',
          'token_digest',
        ],
        UPDATE: ['revoked_at', 'updated_at'],
      },
    },
    'public.appointment_holds': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: [
          'appointment_id',
          'blocked_until',
          'booking_link_id',
          'branch_id',
          'customer_id',
          'ends_at',
          'expires_at',
          'id',
          'kind',
          'performer_user_id',
          'resource_id',
          'starts_at',
          'tenant_id',
        ],
        UPDATE: ['released_at', 'updated_at'],
      },
    },

    // S3-02b, migration 0043.
    'public.internal_notes': {
      table: ['SELECT'],
      columns: {
        INSERT: ['author_user_id', 'body', 'branch_id', 'conversation_id', 'id', 'tenant_id'],
        UPDATE: ['deleted_at', 'updated_at'],
      },
    },
    'public.internal_note_mentions': { table: ['SELECT', 'INSERT'] },
    'public.quick_replies': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['body', 'title', 'updated_at', 'version'] },
    },
    'public.notifications': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['read_at', 'updated_at'] },
    },

    // No INSERT or DELETE (S1-03g, migration 0009): tenants are created only by provision_tenant (spa_platform INSERT revoked in 0027).
    // UPDATE of the profile/configuration columns only (S1-04b, migration 0011): never slug,
    // status, id, tenant_id or created_at.
    'public.tenants': {
      table: ['SELECT'],
      columns: { UPDATE: ['name', 'settings', 'updated_at'] },
    },
    'public.branches': { table: CRUD },
    // Global plan catalog (S1-04c, migration 0012): read only.
    'public.plans': { table: ['SELECT'] },
    // The usage counters only (S1-04d, migration 0013): no plan, quota, date or updated_at.
    'public.subscriptions': {
      table: ['SELECT'],
      columns: { UPDATE: ['used_branches', 'used_users'] },
    },
    // Staff profiles (S1-05a, migration 0014): profile, status and login metadata only; never id,
    // tenant_id or created_at; no DELETE (disabled, not removed). No credential column here.
    'public.users': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'disabled_at',
          'email',
          'full_name',
          'last_login_at',
          'phone_e164',
          'status',
          'updated_at',
        ],
      },
    },
    // Password hash and lockout state (S1-05a, migration 0014): no key change, no DELETE;
    // password_changed_at is set by a trigger only.
    'public.user_credentials': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: ['failed_count', 'locked_until', 'lockout_level', 'password_hash', 'updated_at'],
      },
    },
    // Roles and their grants (S1-05b, migration 0015): rename / version a role, change a grant's
    // scope; never a key, the system key, the creator or the clone source. Owner rows are further
    // protected by triggers.
    'public.roles': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['name', 'updated_at', 'version'] },
    },
    'public.role_permissions': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['scope', 'updated_at'] },
    },
    // Role assignments (S1-05c, migration 0016): change an assignment's role only; a branch move
    // is a delete plus an insert. Owner chain-wide only (trigger).
    'public.user_branch_roles': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['role_id', 'updated_at'] },
    },
    // Durable RBAC revision (S1-08c, migration 0021): what the SECURITY INVOKER bump and
    // lockRbacRevision need: insert the tenant's row, touch updated_at. The revision column is
    // never writable (a trigger assigns nextval on every write); no DELETE (trigger refuses it).
    'public.rbac_revisions': {
      table: ['SELECT'],
      columns: { INSERT: ['tenant_id'], UPDATE: ['updated_at'] },
    },
    // Login sessions (S1-06a, migration 0017): activity, idle expiry and revocation only (final
    // once set, trigger); never the user, the absolute expiry, the device label or the OTP marker.
    // DELETE takes the session's refresh tokens with it (cascade).
    'public.user_sessions': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: {
        UPDATE: [
          'idle_expires_at',
          'last_ip',
          'last_seen_at',
          'revoke_reason',
          'revoked_at',
          'updated_at',
        ],
      },
    },
    // Refresh-token digests (S1-06a, migration 0017): mark used (final, trigger), delete expired.
    'public.refresh_tokens': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['updated_at', 'used_at'] },
    },
    // One-time credential links (S1-06b, migration 0018): INSERT without consumed_at, created_at
    // or updated_at (born live, lifetime CHECK from the real creation time); consume only (kept
    // once, trigger); DELETE of expired or consumed rows only (trigger).
    'public.user_credential_tokens': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: ['created_by', 'expires_at', 'id', 'purpose', 'tenant_id', 'token_hash', 'user_id'],
        UPDATE: ['consumed_at', 'updated_at'],
      },
    },
    // Dormant OTP challenges (S1-06b, migration 0018, Q-05 (d)): INSERT without consumed_at,
    // created_at or updated_at; resend, count, consume; never the user, the draft binding or the
    // channel. Counters and expiry never go down (trigger).
    'public.otp_challenges': {
      table: ['SELECT', 'DELETE'],
      columns: {
        INSERT: [
          'attempts',
          'channel',
          'code_hash',
          'expires_at',
          'id',
          'resend_count',
          'session_draft_id',
          'tenant_id',
          'user_id',
        ],
        UPDATE: [
          'attempts',
          'code_hash',
          'consumed_at',
          'expires_at',
          'resend_count',
          'updated_at',
        ],
      },
    },
    'public.tenant_encryption_keys': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: rewrap('wrapped_dek_enc') },
    },
    'public.tenant_index_keys': {
      table: ['SELECT', 'INSERT'],
      columns: { UPDATE: rewrap('wrapped_index_key_enc') },
    },
    // Append-only and server-stamped (S0-07a): no created_at, updated_at or published_at.
    'public.outbox_events': {
      table: ['SELECT'],
      columns: { INSERT: ['event_type', 'id', 'payload', 'payload_version', 'tenant_id'] },
    },
    'public.audit_logs': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'action',
          'actor_id',
          'actor_kind',
          'after',
          'before',
          'device',
          'id',
          'ip',
          'object_id',
          'object_type',
          'outbox_event_id',
          'request_id',
          'tenant_id',
        ],
      },
    },
  },
  // S2-07a, migration 0037: session and identity columns only, always under tenant RLS.
  [GATEWAY_ROLE]: {
    'public.channel_accounts': {
      columns: {
        SELECT: [
          'desired_state',
          'id',
          'kind',
          'lifecycle',
          'self_uid',
          'session_enc',
          'session_key_version',
          'tenant_id',
        ],
        UPDATE: ['display_name', 'self_uid', 'session_enc', 'session_key_version', 'updated_at'],
      },
    },
    // S15-15a, migration 0099: sync columns only; no customer link or exclusion actor access.
    'public.channel_contacts': {
      columns: {
        SELECT: [
          'account_status',
          'alias_changed_at',
          'alias_name',
          'channel_account_id',
          'excluded_at',
          'external_id',
          'global_id',
          'gone_at',
          'history_pulled_at',
          'id',
          'is_friend',
          'kind',
          'last_synced_at',
          'phone',
          'phone_changed_at',
          'tenant_id',
        ],
        INSERT: [
          'account_status',
          'alias_changed_at',
          'alias_name',
          'channel_account_id',
          'display_name',
          'external_id',
          'global_id',
          'id',
          'is_friend',
          'kind',
          'last_synced_at',
          'member_count',
          'phone',
          'phone_changed_at',
          'tenant_id',
        ],
        UPDATE: [
          'account_status',
          'alias_changed_at',
          'alias_name',
          'display_name',
          'global_id',
          'gone_at',
          'history_pulled_at',
          'is_friend',
          'last_synced_at',
          'member_count',
          'phone',
          'phone_changed_at',
          'updated_at',
        ],
      },
    },
    // S26-01a, migration 0118: source URL only; never storage_key or fetch state.
    'public.channel_avatars': {
      columns: {
        SELECT: ['channel_account_id', 'external_id', 'id', 'kind', 'source_url', 'tenant_id'],
        INSERT: ['channel_account_id', 'external_id', 'id', 'kind', 'source_url', 'tenant_id'],
        UPDATE: ['source_url', 'updated_at'],
      },
    },
    // Existing DEKs only; gateway never creates or rotates tenant keys.
    'public.tenant_encryption_keys': {
      columns: {
        SELECT: [
          'created_at',
          'dek_kcv',
          'id',
          'key_version',
          'master_key_kcv',
          'master_key_version',
          'tenant_id',
          'wrapped_dek_enc',
        ],
      },
    },
    // latestVersion(..., true) checks existence under RLS, without reading index key material.
    'public.tenant_index_keys': { columns: { SELECT: ['tenant_id'] } },
  },
  // The outbox relay (S0-08, CLAUDE.md invariant 1 exception 1).
  [RELAY_ROLE]: {
    'public.outbox_events': { table: ['SELECT'], columns: { UPDATE: ['published_at'] } },
  },
  // The Super Admin (CLAUDE.md invariant 1, exception 3). No write of its own on tenants or
  // subscriptions since S1-16n2 (migration 0029; INSERT on tenants went in 0027): tenants and
  // subscriptions change only through the approved SECURITY DEFINER functions (DEFINER_FUNCTIONS).
  // Nothing on branches, keys, audit or outbox, nor on users, user_credentials, roles,
  // role_permissions, user_branch_roles, user_sessions, refresh_tokens, user_credential_tokens or
  // otp_challenges, channel_accounts, channel_account_status_events, channel_account_branches,
  // channel_events_raw, customers,
  // customer_identities, customer_assignees, conversations, conversation_reads, messages or
  // message_keys, attachments, customer_assignee_events, conversation_response_events,
  // internal_notes, internal_note_mentions, quick_replies, notifications, customer_merges,
  // customer_tag_defs, customer_tags, customer_field_defs, customer_notes, consents,
  // customer_clinical_notes, customer_clinical_profiles, customer_clinical_photos,
  // customer_clinical_session_metrics, customer_clinical_visibility,
  // push_subscriptions, user_notification_settings, customer_phone_claims, services,
  // branch_services, resources, branch_opening_hours, branch_closures, branch_booking_settings,
  // branch_performers, staff_skills, appointments, appointment_reminders, appointment_status_history,
  // booking_links, appointment_holds, shift_templates, shift_template_segments, shifts,
  // staff_weekly_schedules, time_off_requests, time_off_request_history, shift_swap_requests,
  // shift_swap_request_history, opt_outs,
  // opt_out_events, segments, campaigns, campaign_enrollments, campaign_status_history,
  // campaign_recipients, campaign_channel_accounts (erd.md §2).
  // Its one S2 table is the global platform_channel_health.
  [PLATFORM_ROLE]: {
    // Plus the tenant directory (S1-06c, migration 0019; widened in S1-16b, migration 0023): SELECT
    // of the list/detail columns only (never tenant_id or settings), every tenant
    // (platform_directory, POLICY_EXCEPTIONS), for the Super Admin tenant list.
    'public.tenants': {
      columns: {
        SELECT: ['created_at', 'id', 'name', 'slug', 'status', 'updated_at'],
      },
    },
    // The routing table (S0-09a): read-only since 0030; hostnames change through the definers.
    'public.tenant_domains': { table: ['SELECT'] },
    // The global plan catalog (S1-04c, migration 0012): Super Admin manages it.
    'public.plans': { table: CRUD },
    // SELECT of every column across tenants (S1-16b, migration 0023, platform_directory); no write
    // (INSERT and UPDATE of 0013 revoked in 0029).
    'public.subscriptions': {
      columns: {
        SELECT: [
          'branch_quota',
          'created_at',
          'ends_at',
          'id',
          'plan_id',
          'starts_at',
          'tenant_id',
          'updated_at',
          'used_branches',
          'used_users',
          'user_quota',
        ],
      },
    },
    // Super Admin accounts (S1-15a, migration 0020): no DELETE (disabled, not removed), never id,
    // email or created_at.
    'public.platform_admins': {
      table: ['SELECT', 'INSERT'],
      columns: {
        UPDATE: [
          'failed_count',
          'full_name',
          'last_login_at',
          'last_totp_step',
          'locked_until',
          'lockout_level',
          'password_hash',
          'status',
          'totp_secret_enc',
          'updated_at',
        ],
      },
    },
    // Append-only and server-stamped (S1-15a, migration 0020; trigger for every role).
    'public.platform_audit_logs': {
      table: ['SELECT'],
      columns: {
        INSERT: [
          'action',
          'admin_id',
          'after',
          'before',
          'id',
          'ip',
          'request_id',
          'target_tenant_id',
        ],
      },
    },
    // As spa_app on user_sessions / refresh_tokens (S1-15a, migration 0020).
    'public.platform_sessions': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: {
        UPDATE: [
          'idle_expires_at',
          'last_ip',
          'last_seen_at',
          'revoke_reason',
          'revoked_at',
          'updated_at',
        ],
      },
    },
    'public.platform_refresh_tokens': {
      table: ['SELECT', 'INSERT', 'DELETE'],
      columns: { UPDATE: ['updated_at', 'used_at'] },
    },
    // S2-18a, migration 0039, Q-25 (b): read-only copy of session health; its only writer is
    // channel_health_sync (DEFINER_FUNCTIONS). No other role holds anything on it.
    'public.platform_channel_health': { table: ['SELECT'] },
  },
};

/** Sequences a runtime role or PUBLIC may use: `schema.sequence` -> `role-PRIVILEGE` list. */
export const SEQUENCE_CONTRACT: Readonly<Record<string, readonly string[]>> = {
  // S1-08c (migration 0021): the RBAC revision source. nextval from the invoker revision trigger;
  // USAGE allows nextval / currval, never setval.
  'public.rbac_revision_seq': ['spa_app-USAGE'],
};

/**
 * Tables WITH a tenant_id column that are exempt from the tenant RLS rules (ENABLE, FORCE, policy):
 * exact `schema.table` → reason. Never exempts ownership, privilege, role or view rules, nor the
 * tenant_id type rules. An exempt table must grant NOTHING to any role but its owner (spa_app,
 * spa_relay, PUBLIC or any other grantee, table or column level; #104), except the table-level
 * privileges PRIVILEGE_CONTRACT lists for spa_platform on it (tenant_domains, S1-03; a contract
 * entry for any other role on an exempt table is itself an error). spa_app's access is through a
 * reviewed DEFINER_FUNCTIONS entry only. An entry whose table has ENABLE + FORCE RLS is unneeded.
 */
export const RLS_EXEMPT: Names = {
  // S0-09a, owner decision 22/10 (option a), CLAUDE.md invariant 1. spa_app holds no privilege on
  // it (so it is not in GLOBAL_TABLES either): its only access is public.lookup_tenant(text).
  // spa_platform only SELECTs it (PRIVILEGE_CONTRACT; INSERT and DELETE of 0008 revoked in 0030):
  // hostnames are written by the lifecycle definers and provision_tenant.
  'public.tenant_domains':
    'Global Host → tenant routing (hostname → tenant_id only), read before any tenant context exists',
};

/**
 * Relations WITHOUT a tenant_id column that a runtime role may access at all: exact
 * `schema.table` → reason. A business table that forgot tenant_id is not listed here, so it fails;
 * an entry no runtime role can access is unused. drizzle.__drizzle_migrations is
 * migrator bookkeeping that no runtime role can access, so it needs no entry.
 */
export const GLOBAL_TABLES: Names = {
  // S1-04c, migration 0012, erd.md §2-§3. spa_app SELECT, spa_platform CRUD.
  'public.plans':
    'System-wide plan catalog (code, name, quotas, features, price note): no tenant or personal data; every tenant may read every plan',
  // S1-15a, migration 0020, erd.md §5 (CLAUDE.md invariant 1 exception 3). spa_platform only; no
  // tenant data: they belong to the operator, not to a tenant.
  'public.platform_admins':
    'Super Admin accounts (operator staff, not tenant users): credentials and lockout state, spa_platform only',
  'public.platform_audit_logs':
    'Append-only audit of Super Admin actions without a tenant context (login, logout, resets), spa_platform only',
  'public.platform_sessions': 'Super Admin login sessions, spa_platform only',
  'public.platform_refresh_tokens':
    'Super Admin refresh-token digests (rotation and reuse detection), spa_platform only',
  // S2-18a, migration 0039, Q-25 (b), erd.md §8: account_tenant_id (not tenant_id) names the
  // owning tenant, like platform_audit_logs.target_tenant_id.
  'public.platform_channel_health':
    "Super Admin copy of each active channel account's session health: ids, state and instants only, no personal data; spa_platform SELECT only, written only by channel_health_sync",
};

/**
 * SECURITY DEFINER functions in non-system schemas that a runtime role may EXECUTE, or that a
 * trigger fires on a relation a runtime role can write, directly, through partition routing or
 * through an ON DELETE / ON UPDATE action: exact `schema.name(type, type)` → reason (argument
 * TYPES only, identifiers quoted only when needed). A listed function owned by a superuser or
 * BYPASSRLS role still fails.
 */
export const DEFINER_FUNCTIONS: Names = {
  // S2-07a, migration 0037, Q-21 (a): EXECUTE for spa_gateway only. Loops over tenant_domains
  // tenant ids (provisioning guarantees a protected default domain) under tenant_isolation,
  // refuses an existing context, returns only tenant_id,
  // channel_account_id and desired_state; asserted in test/db/gateway-role.test.sql and
  // test/isolation/gateway-role.test.ts.
  'public.gateway_list_channel_accounts()':
    'Gateway account directory: three columns only, each tenant read under its normal RLS policy',
  // S2-18a, migration 0039, Q-25 (b), erd.md decision 15: EXECUTE for spa_app only. Takes only an
  // id, refuses a missing or empty context (42501), reads that one account under tenant_isolation
  // (FOR SHARE; another tenant's is P0002), recomputes every value and upserts or deletes its
  // platform_channel_health row; never overwrites another tenant's row (23505) and never changes
  // app.tenant_id; asserted in test/db/platform-channel-health.test.sql and
  // test/isolation/platform-channel-health.test.ts.
  'public.channel_health_sync(uuid)':
    'Platform session-health copy: syncs one account of the current tenant, read under its normal RLS policy; the caller passes no value',

  // S8-04c, migration 0083, erd.md decision 54: no role has EXECUTE; these run only from stock_movements
  // triggers and remain under FORCE RLS. Asserted in test/db/inventory-stock-balances.test.sql.
  'public.stock_movements_prepare()':
    'Calculates stocktake deltas and initializes a zero balance row inside the movement insert',
  'public.stock_movements_apply()':
    'Applies each accepted ledger delta to its tenant-scoped balance atomically',

  // S0-09a (migration 0007): owner spa_migrator, search_path pg_catalog, static exact equality on
  // the canonical hostname, returns only the tenant UUID or NULL; hardening asserted in
  // test/db/tenant-domains.test.sql and test/db/tenant-resolution.test.ts.
  'public.lookup_tenant(text)':
    'Host → tenant UUID routing over tenant_domains only; reads no tenant business table',
  // S1-16c (migration 0024, CLAUDE.md invariant 1 exception 3, Q-17 (a)): EXECUTE for spa_platform
  // only. Closed 7-action catalogue with exact bounded before/after shapes; inserts exactly one
  // outbox_events, one audit_logs (actor 'platform') and one platform_audit_logs row for an
  // EXISTING tenant, reads only tenants and platform_admins; asserted in
  // test/db/platform-tenant-audit.test.sql and platform-tenant-audit.test.ts.
  'public.platform_record_tenant_audit(uuid, uuid, text, uuid, jsonb, jsonb, inet, uuid)':
    'Platform tenant audit: writes the audit_logs row, its outbox event and platform_audit_logs in the caller transaction for a closed action list',
  // S1-16d (migration 0025, CLAUDE.md invariant 1 exception 3, Q-14 (a), Q-17 (a)): EXECUTE for
  // spa_platform only. Creates a NEW tenant atomically in the caller transaction (tenant, default
  // domain, subscription, wrapped keys, the five system roles, first branch, invited owner,
  // activation digest, creation audit) and refuses an existing id or slug; asserted in
  // test/db/platform-provisioning.test.sql and platform-provisioning.test.ts.
  'public.provision_tenant(uuid, text, text, text, uuid, integer, integer, integer, text, bytea, text, bytea, text, uuid, text, uuid, text, text, text, bytea, uuid, inet, uuid)':
    'Atomic provisioning of a new tenant (tenant, domain, subscription, wrapped keys, system roles, first branch, invited owner, activation digest, creation audit); never touches an existing tenant',
  // S1-16j (migration 0028, CLAUDE.md invariant 1 exception 3, Q-14 (a), Q-17 (a), Q-19 (a)): EXECUTE
  // for spa_platform only; each runs inside withPlatformTenant(<target>) (any other context fails
  // 42501), changes exactly the state its name says for that one tenant and writes the audit in both
  // places in the same transaction; asserted in test/db/platform-lifecycle.test.sql and
  // platform-lifecycle.test.ts.
  'public.platform_suspend_tenant(uuid, uuid, inet, uuid)':
    'Suspends one tenant (status, session cutoff) with its audit and tenant.suspended outbox event',
  'public.platform_reactivate_tenant(uuid, uuid, inet, uuid)':
    'Reactivates one suspended tenant; the session cutoff is kept; audit and tenant.reactivated outbox event',
  'public.platform_change_subscription(uuid, uuid, uuid, integer, integer, inet, uuid)':
    'Changes the plan and quotas of one tenant subscription (below usage allowed, warned by the app) with its audit',
  'public.platform_add_tenant_domain(uuid, uuid, text, inet, uuid)':
    'Adds a custom hostname to one tenant (taken and root-domain names refused) with audit and tenant_domains.changed event',
  'public.platform_remove_tenant_domain(uuid, uuid, text, inet, uuid)':
    'Removes a non-default hostname the tenant holds, with audit and tenant_domains.changed event',
  'public.platform_reissue_owner_activation(uuid, uuid, bytea, inet, uuid)':
    'Reissues the activation link (digest only) of the original owner while still invited, with its audit',
};

/**
 * Permissive policies on tenant tables that apply to a runtime role WITHOUT the tenant predicate:
 * exact `schema.table.policy` → reason. Every other permissive policy that applies to spa_app,
 * spa_relay or spa_platform must use TENANT_SHAPE. A listed policy still counts as covering its
 * commands for the roles it applies to; an entry whose policy is gone is stale.
 */
export const POLICY_EXCEPTIONS: Names = {
  // S0-08 (migration 0006, CLAUDE.md invariant 1 exception 1): the relay reads pending events of
  // every tenant and only marks published_at; asserted in test/db/outbox-relay.test.ts.
  'public.outbox_events.relay_read': 'Outbox relay: reads recent or pending events of all tenants',
  'public.outbox_events.relay_mark_published':
    'Outbox relay: sets published_at once, bounded by created_at and now()',
  // S1-06c (migration 0019, CLAUDE.md invariant 1 exception 3, Q-14 (a)): spa_platform lists tenants
  // for the Super Admin tenant list (S1-16); its column grant limits what is readable (S1-16b,
  // migration 0023); asserted in test/db/platform.test.ts.
  'public.tenants.platform_directory':
    'Tenant directory: spa_platform reads list/detail columns of every tenant (column grant, no settings)',
  'public.subscriptions.platform_directory':
    'Subscription directory: spa_platform reads every tenant subscription (plan, quotas, counters) for the Super Admin',
};

export interface Lists {
  exempt: Names;
  globals: Names;
  definers: Names;
  policies: Names;
}
export const SHIPPED: Lists = {
  exempt: RLS_EXEMPT,
  globals: GLOBAL_TABLES,
  definers: DEFINER_FUNCTIONS,
  policies: POLICY_EXCEPTIONS,
};

/** Validator options of every shipped check: the live test, the fixture baseline, the gate. */
export const SHIPPED_OPTIONS = {
  lists: SHIPPED,
  contract: PRIVILEGE_CONTRACT,
  sequences: SEQUENCE_CONTRACT,
};

// The tenant predicate as pg_get_expr deparses it, tolerant only of cosmetic differences: parens,
// an optional pg_catalog. qualifier, an optional ::text on the literal, operand order. Anything
// else fails: `... OR true`, `IS NOT NULL`, another setting or column, evil.current_setting, and
// the missing_ok form (it returns NULL, an empty result instead of an error, which invariant 1
// forbids).
const SETTING = String.raw`\(*(?:pg_catalog\.)?current_setting\('app\.tenant_id'(?:::text)?\)\)*::uuid`;
export const TENANT_SHAPE = new RegExp(
  String.raw`^\(*(?:tenant_id = ${SETTING}|${SETTING} = tenant_id)\)*$`,
);
export const normalizeExpression = (expr: string) => expr.replace(/\s+/g, ' ').trim();
