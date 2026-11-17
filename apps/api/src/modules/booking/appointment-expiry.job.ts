import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { expireProposal } from './appointment-jobs.repository.js';

const runner: JobRunner = {
  async run(data, job) {
    const delay = await job.inTenant((tx) =>
      expireProposal(tx, String(data.appointmentId), String(data.proposedStartsAt)),
    );
    if (delay !== null) await job.delay(Math.min(delay, 300_000));
  },
};
export const PROPOSAL_EXPIRY_HANDLERS: JobHandlers = {
  'booking.proposal_expiry': { 1: runner },
};
