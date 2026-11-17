import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { alertPendingOverdue } from './appointment-jobs.repository.js';

const runner: JobRunner = {
  async run(data, job) {
    const delay = await job.inTenant((tx) => alertPendingOverdue(tx, String(data.appointmentId)));
    if (delay !== null) await job.delay(Math.min(delay, 300_000));
  },
};
export const PENDING_OVERDUE_HANDLERS: JobHandlers = {
  'booking.pending_overdue': { 1: runner },
};
