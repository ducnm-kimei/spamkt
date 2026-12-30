import { UNFRIENDED_LIMIT } from '@spamkt/shared';

// Import for its effect: this test file runs with a campaign quota of 3 an hour and 25 a day, low
// enough to reach. The real values (a stranger every 5 minutes, friends 138 an hour) are asserted in
// test/chat/send-rate.test.ts. Vitest isolates modules per file, so no other file sees this.
// The gap between strangers is off here; a test that needs it sets minGapMs back.
Object.assign(UNFRIENDED_LIMIT as { perHour: number; perDay: number; minGapMs: number }, {
  perHour: 3,
  perDay: 25,
  minGapMs: 0,
});
