// S5-11b; CLAUDE.md invariants 1, 2, 7: dashboard counts of the caller, one withTenant. Permissions
// are re-read in the transaction (no cache); each card counts within the scope of its own
// permission. Fixed statement count: today+settings, one SELECT of all allowed cards, and the
// three of loadAffected. Counts only: no names, phones, texts.
import { Injectable } from '@nestjs/common';
import {
  AFFECTED_DEFAULT_DAYS,
  AFFECTED_LIMIT,
  type DashboardResponse,
  dashboardResponseSchema,
  effectiveSlaMinutes,
  localDayUtcRange,
  planHasInventory,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { withTenant } from '../../platform/db/index.js';
import { loadAffected } from '../booking/appointment-affected.repository.js';
import { effectiveOf } from '../booking/booking-access.js';
import { approvalScopeWhere, DASHBOARD_CARD_SQL, type DashboardWindow } from './dashboard-cards.js';

const DAY_MS = 86_400_000;
const addDays = (day: string, days: number) =>
  new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
const iso = (ms: number) => new Date(ms).toISOString();

@Injectable()
export class DashboardService {
  get(actor: { tenantId: string; userId: string }): Promise<DashboardResponse> {
    return withTenant(actor.tenantId, async (tx) => {
      const { userId } = actor;
      const effective = await effectiveOf(tx, userId);
      const head = (
        await tx.execute<{ today: string; settings: unknown; features: string[] | null }>(sql`
          SELECT (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS "today",
            (SELECT settings FROM tenants WHERE id = ${actor.tenantId}::uuid) AS "settings",
            (SELECT p.features FROM subscriptions s JOIN plans p ON p.id = s.plan_id
              WHERE s.tenant_id = ${actor.tenantId}::uuid) AS "features"`)
      ).rows[0]!;
      const today = head.today;
      const [dayStart, dayEnd] = localDayUtcRange(today);
      const slaMinutes = effectiveSlaMinutes(head.settings);
      const window: DashboardWindow = {
        dayStart: iso(dayStart),
        dayEnd: iso(dayEnd),
        weekStart: iso(localDayUtcRange(addDays(today, -6))[0]),
        slaMinutes,
        inventoryEnabled: head.features != null && planHasInventory(head.features),
      };
      const parts: SQL[] = [];
      for (const [key, build] of Object.entries(DASHBOARD_CARD_SQL)) {
        const card = build(effective, userId, window);
        if (card) parts.push(sql`(${card}) AS ${sql.identifier(key)}`);
      }
      const cards: Record<string, unknown> = {};
      if (parts.length > 0) {
        const row = (
          await tx.execute<Record<string, unknown>>(sql`SELECT ${sql.join(parts, sql`, `)}`)
        ).rows[0]!;
        Object.assign(cards, row);
      }
      if (cards.unansweredChats)
        cards.unansweredChats = { ...(cards.unansweredChats as object), slaMinutes };
      const approvalWhere = approvalScopeWhere(effective, userId);
      if (approvalWhere) {
        const items = await loadAffected(tx, {
          scopeWhere: approvalWhere,
          fromMs: dayStart,
          toMs: localDayUtcRange(addDays(today, AFFECTED_DEFAULT_DAYS - 1))[1],
        });
        cards.affectedAppointments = {
          count: Math.min(items.length, AFFECTED_LIMIT),
          capped: items.length > AFFECTED_LIMIT,
        };
      }
      return dashboardResponseSchema.parse({ date: today, cards });
    });
  }
}
