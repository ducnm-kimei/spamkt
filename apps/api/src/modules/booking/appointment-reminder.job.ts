import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, type JobHandlers, type JobRunner } from '../../platform/queue/index.js';
import { processAppointmentReminders } from './appointment-reminder.repository.js';

/** Transactional outbox only; version allows moving away and back to the same start. */
export async function enqueueAppointmentReminder(
  tx: Tx,
  appointmentId: string,
  startsAt: string | Date,
  version: number,
) {
  const startsAtIso = new Date(startsAt).toISOString();
  const tenantId = (
    await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)
  ).rows[0]!.id;
  await enqueue(
    tx,
    {
      tenantId,
      type: 'reminder.appointment',
      version: 1,
      data: { appointmentId, startsAt: startsAtIso },
    },
    undefined,
    {
      jobId: uuidv5(
        `${appointmentId.toLowerCase()}/reminder/${startsAtIso}/${version}`,
        uuidv5.URL,
      ),
    },
  );
}

const runner: JobRunner = {
  async run(data, job) {
    const id = String(data.appointmentId);
    const startsAt = String(data.startsAt);
    const delay = await job.inTenant(async (tx) => {
      const next = await processAppointmentReminders(tx, id, startsAt);
      if (next !== null) return next;
      const pending = (
        await tx.execute<{ queued: boolean }>(sql`SELECT EXISTS (
          SELECT 1 FROM appointment_reminders WHERE appointment_id=${id}::uuid
            AND starts_at=${startsAt}::timestamptz AND status='queued'
            AND outbound_message_id IS NULL) AS queued`)
      ).rows[0]!.queued;
      return pending ? 0 : null;
    });
    // A replay leaves the due row pending: back off instead of immediately scanning it again.
    if (delay !== null) await job.delay(Math.min(delay <= 0 ? 60_000 : delay, 3_600_000));
  },
};
export const APPOINTMENT_REMINDER_HANDLERS: JobHandlers = {
  'reminder.appointment': { 1: runner },
};
