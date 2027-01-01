// S36-02b: marks a call nobody answered missed. Queued with the call; a job that runs early waits for
// the rest of the ring time, and a call already answered or closed is left alone (idempotent).
import type { JobHandlers, JobRunner } from '../../platform/queue/index.js';
import { expireRinging, ringingMsLeft } from './call.repository.js';

const runner: JobRunner = {
  async run(data, job) {
    const callId = String(data.callId);
    const ms = await job.inTenant(async (tx) => {
      await expireRinging(tx, callId);
      return ringingMsLeft(tx, callId);
    });
    if (ms !== null) await job.delay(Math.max(250, ms));
  },
};
export const CALL_TIMEOUT_HANDLERS: JobHandlers = { 'call.ring_timeout': { 1: runner } };
