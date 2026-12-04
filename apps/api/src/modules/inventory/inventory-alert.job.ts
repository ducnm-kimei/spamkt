import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { NOTIFICATIONS_CHANGED_EVENT, writeChatEvent } from '../chat/chat-events.js';
import { enqueueNotificationPush } from '../chat/notifications/notifications.repository.js';
import { alertCountsForUser } from './inventory-alerts.repository.js';
import { inventoryEnabled } from './inventory-scope.js';
import {
  enqueueInventoryAlert,
  inventoryAlertStart,
  nextInventoryAlertDay,
} from './inventory-alert.schedule.js';

const RECIPIENTS_MAX = 200;
const CANDIDATES_MAX = 2_000;
const PAGE = 100;
const BELL_BATCH = 50;

export function createInventoryAlertHandlers(deps: { now?: () => number } = {}): JobHandlers {
  const now = deps.now ?? Date.now;
  const runner: JobRunner = {
    async run(data, job) {
      const day = String(data.day);
      const start = inventoryAlertStart(day);
      const at = now();
      if (at < start) return job.delay(start - at);

      const armed = await job.inTenant(async (tx) => {
        if (!(await inventoryEnabled(tx))) return false;
        await enqueueInventoryAlert(tx, nextInventoryAlertDay(at));
        return true;
      });
      if (!armed) return;

      await job.inTenant(async (tx) => {
        const notified: string[] = [];
        let after: string | null = null;
        let examined = 0;
        let recipients = 0;
        while (examined < CANDIDATES_MAX && recipients < RECIPIENTS_MAX) {
          const limit = Math.min(PAGE, CANDIDATES_MAX - examined);
          const { rows }: { rows: { id: string }[] } = await tx.execute<{ id: string }>(
            sql`
              SELECT u.id::text AS id FROM users u
              WHERE u.status = 'active'
                AND ${after === null ? sql`true` : sql`u.id > ${after}::uuid`}
              ORDER BY u.id LIMIT ${limit}`,
          );
          examined += rows.length;
          for (const { id } of rows) {
            if ((await alertCountsForUser(tx, id)) === undefined) continue;
            recipients++;
            const inserted = await tx.execute<{ id: string }>(sql`
              INSERT INTO notifications (id, tenant_id, user_id, kind, conversation_id, ref_id, dedupe_key)
              VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${id}::uuid,
                'inventory_alert', NULL, NULL, ${`inventory_alert:${day}`})
              ON CONFLICT (tenant_id, user_id, dedupe_key) DO NOTHING RETURNING id::text AS id`);
            if (inserted.rows[0]) {
              await enqueueNotificationPush(tx, inserted.rows[0].id);
              notified.push(id);
            }
            if (recipients === RECIPIENTS_MAX) break;
          }
          if (rows.length < limit) break;
          after = rows[rows.length - 1]!.id;
        }
        for (let i = 0; i < notified.length; i += BELL_BATCH) {
          await writeChatEvent(tx, NOTIFICATIONS_CHANGED_EVENT, {
            userIds: notified.slice(i, i + BELL_BATCH),
          });
        }
      });
    },
  };
  return { 'inventory.alert': { 1: runner } };
}

export const INVENTORY_ALERT_HANDLERS: JobHandlers = createInventoryAlertHandlers();
