// S5-11b; CLAUDE.md invariant 2: one scalar SQL fragment per card, each built from the
// scope of the card's own permission. A card without its permission yields undefined: the
// subselect and the key are left out altogether (never 0). Values are bind parameters.
import { type DashboardCardKey, type EffectivePermissions, scopeOf } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { appointmentScopeWhere } from '../booking/appointment-scope.js';
import { campaignBookingsCardSql } from '../campaign/campaign-report.repository.js';
import { campaignViewWhere } from '../campaign/campaign-scope.js';
import { CHANNEL_ACCOUNT_RESOURCE } from '../channel/channel-health.repository.js';
import { conversationNotBlockedSql } from '../channel/blocked-contacts.js';
import { CONVERSATION_VIEW } from '../chat/conversation-scope.js';
import { collectedRevenueSql } from '../customer/billing/customer-billing-reports.repository.js';
import { customerAccessOf, customerScopeWhere, notMerged } from '../customer/customer-scope.js';
import { coverageOf } from '../inventory/inventory-access.js';
import { expiringCountSql, lowStockCountSql } from '../inventory/inventory-alerts.repository.js';
import { scopePredicate } from '../rbac/scope-sql.js';

export interface DashboardWindow {
  /** Instants (ISO, UTC) of the Vietnam day: [dayStart, dayEnd), 7-day start. */
  readonly dayStart: string;
  readonly dayEnd: string;
  readonly weekStart: string;
  readonly slaMinutes: number | null;
  readonly inventoryEnabled: boolean;
}

type Card = (
  effective: EffectivePermissions,
  userId: string,
  window: DashboardWindow,
) => SQL | undefined;

const ts = (iso: string) => sql`${iso}::timestamptz`;
/** Approval cards need both appointment.view and appointment.approve: the two scopes are AND-ed. */
export function approvalScopeWhere(effective: EffectivePermissions, userId: string) {
  const view = scopeOf(effective, 'appointment.view');
  const approve = scopeOf(effective, 'appointment.approve');
  if (!view || !approve) return undefined;
  return sql`(${appointmentScopeWhere({ userId, scope: view })} AND ${appointmentScopeWhere({ userId, scope: approve })})`;
}

const count = (from: SQL, where: SQL) => sql`SELECT count(*)::int FROM ${from} WHERE ${where}`;

// Appointment cards alias the table as `a` (appointmentScopeWhere names its columns that way).
const appointmentCard =
  (extra: (w: DashboardWindow) => SQL): Card =>
  (effective, userId, window) => {
    const scope = scopeOf(effective, 'appointment.view');
    if (!scope) return undefined;
    return count(
      sql`appointments a`,
      sql`${extra(window)} AND ${appointmentScopeWhere({ userId, scope })}`,
    );
  };

export const DASHBOARD_CARD_SQL: Record<Exclude<DashboardCardKey, 'affectedAppointments'>, Card> = {
  inventory: (effective, _userId, window) => {
    if (
      (!scopeOf(effective, 'inventory.view') && !scopeOf(effective, 'inventory.manage')) ||
      !window.inventoryEnabled
    )
      return undefined;
    const cov = coverageOf(effective, ['inventory.view', 'inventory.manage']);
    return sql`SELECT json_build_object('lowStock', (${lowStockCountSql(cov)}),
      'expiring', (${expiringCountSql(cov, sql`COALESCE((SELECT expiry_alert_days FROM inventory_settings), 30)`)}))`;
  },
  campaignBookings: (effective, userId, w) => campaignBookingsCardSql(effective, userId, w),
  revenueToday: (effective, userId, w) =>
    collectedRevenueSql(
      {
        userId,
        payment: scopeOf(effective, 'customer.payment'),
        report: scopeOf(effective, 'report.view'),
      },
      { start: w.dayStart, end: w.dayEnd },
    ),
  unansweredChats: (effective, userId, w) => {
    const scope = scopeOf(effective, 'chat.view');
    if (!scope) return undefined;
    const overdue = sql`coalesce(awaiting_reply_since <= now() - make_interval(mins => ${w.slaMinutes}::int), false)`;
    return sql`SELECT json_build_object('awaiting', count(*)::int,
      'overdueSla', (count(*) FILTER (WHERE ${overdue}))::int)
      FROM conversations
      WHERE awaiting_reply_since IS NOT NULL AND ${scopePredicate(CONVERSATION_VIEW, { userId, scope })}
        AND ${conversationNotBlockedSql()}`;
  },
  appointmentsToday: appointmentCard(
    (w) => sql`a.starts_at >= ${ts(w.dayStart)} AND a.starts_at < ${ts(w.dayEnd)}
      AND a.status IN ('confirmed', 'checked_in', 'in_progress', 'completed', 'no_show')`,
  ),
  appointmentsPending: (effective, userId, w) => {
    const where = approvalScopeWhere(effective, userId);
    if (!where) return undefined;
    // S28-06: a request from before today is past due, as on the pending tab.
    return count(
      sql`appointments a`,
      sql`a.status = 'pending' AND a.starts_at >= ${ts(w.dayStart)} AND ${where}`,
    );
  },
  timeOffPending: (effective, userId) => {
    const scope = scopeOf(effective, 'shift.manage');
    if (!scope) return undefined;
    return count(
      sql`time_off_requests t`,
      sql`t.status = 'pending' AND ${scopePredicate({ branchId: sql`t.branch_id` }, { userId, scope })}`,
    );
  },
  newCustomers7d: (effective, userId, w) => {
    if (!scopeOf(effective, 'customer.view')) return undefined;
    const access = customerAccessOf(effective, userId);
    return count(
      sql`customers`,
      sql`${notMerged} AND customers.created_at >= ${ts(w.weekStart)} AND ${customerScopeWhere(access)}`,
    );
  },
  zaloAlerts: (effective, userId) => {
    const scope = scopeOf(effective, 'channel.view');
    if (!scope) return undefined;
    return count(
      sql`channel_accounts`,
      sql`lifecycle = 'active' AND session_state IN ('qr_required', 'taken_over', 'blocked')
        AND ${scopePredicate(CHANNEL_ACCOUNT_RESOURCE, { userId, scope })}`,
    );
  },
  // S6-11c: campaigns the caller may view (create or approve, any-of) that paused themselves.
  autoPausedCampaigns: (effective, userId) => {
    if (!scopeOf(effective, 'campaign.create') && !scopeOf(effective, 'campaign.approve'))
      return undefined;
    return count(
      sql`campaigns`,
      sql`status = 'auto_paused' AND ${campaignViewWhere(effective, userId)}`,
    );
  },
  // US-BKG-20: the caller's own confirmed appointments starting within 2 hours, not acknowledged.
  unacknowledged: (effective, userId) =>
    appointmentCard(
      () => sql`a.performer_user_id = ${userId}::uuid AND a.status = 'confirmed'
        AND a.performer_ack_at IS NULL AND a.starts_at >= now()
        AND a.starts_at < now() + interval '2 hours'`,
    )(effective, userId, undefined as never),
};
