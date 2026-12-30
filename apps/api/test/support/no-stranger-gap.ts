import { UNFRIENDED_LIMIT } from '@spamkt/shared';

// Import for its effect: this test file sends to several strangers in a row and is not about their
// pace (one every 5 minutes, asserted in campaign-feed.test.ts and test/chat/send-rate.test.ts).
// Negative, not 0: queued_at is the database's real time, which may lie after a test's fixed clock.
// Vitest isolates modules per file, so no other file sees this.
Object.assign(UNFRIENDED_LIMIT as { perHour: number; minGapMs: number }, {
  perHour: 150,
  minGapMs: -86_400_000,
});
