// S36-02b, S36-05b: brings the tenant's calls up to now while the call it was queued with rings or
// waits; the customer's polls do the same, so a lost job only costs time. Idempotent: a call already
// answered or closed is left alone. No sleep is longer than one ring, so one job per call is enough
// also when the call starts to ring while its job sleeps.
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { expireCalls, lockCalls, openMsLeft, promoteCalls } from './call.repository.js';

const runner: JobRunner = {
  async run(data, job) {
    const ms = await job.inTenant(async (tx) => {
      await lockCalls(tx);
      await expireCalls(tx);
      await promoteCalls(tx);
      return openMsLeft(tx, String(data.callId));
    });
    if (ms !== null) await job.delay(Math.max(250, ms));
  },
};
export const CALL_TIMEOUT_HANDLERS: JobHandlers = { 'call.ring_timeout': { 1: runner } };
