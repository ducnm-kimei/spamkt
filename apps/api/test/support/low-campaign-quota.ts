import { UNFRIENDED_LIMIT } from '@spamkt/shared';

// Import for its effect: this test file runs with a campaign quota of 3 an hour and 25 a day, low
// enough to reach. The real values (150 an hour, no daily cap in practice) are asserted in
// test/chat/send-rate.test.ts. Vitest isolates modules per file, so no other file sees this.
Object.assign(UNFRIENDED_LIMIT as { perHour: number; perDay: number }, { perHour: 3, perDay: 25 });
