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
    const delay = await job.inTenant((tx) =>
      processAppointmentReminders(tx, String(data.appointmentId), String(data.startsAt)),
    );
    if (delay !== null) await job.delay(Math.min(delay, 3_600_000));
  },
};
export const APPOINTMENT_REMINDER_HANDLERS: JobHandlers = {
  'reminder.appointment': { 1: runner },
};
