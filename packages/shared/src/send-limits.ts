// A16 (owner, 07/12/2026; S15-13): per Zalo account send pacing, shared by the gateway (child
// process send windows) and the core (BullMQ send queue). Every send is spaced at least `minGapMs`
// plus a random [0, jitterMs) apart; `findUser` lookups and `getUserInfo` profile lookups are capped
// per hour. There is no general hour/day send ceiling and no campaign share: a config override may
// only tighten these numbers and may re-impose a ceiling in [1, maxCeiling]. Campaigns also obey UNFRIENDED_LIMIT / FRIEND_LIMIT.
export const ZALO_SEND_LIMITS = Object.freeze({
  minGapMs: 2_000,
  jitterMs: 1_000,
  lookupsPerHour: 30,
  // getUserInfo (S15-09, ADR 0003 M14): profile lookups by Zalo uid, their own hourly window.
  profilesPerHour: 20,
  // Owner 22/12/2026: at most one profile call (up to 50 uids) every 10 minutes per account.
  profileGapMs: 600_000,
  maxCeiling: 1_000,
} as const);

// Owner 25/12/2026: background phone lookups (campaigns, uploaded lists) take only this much of
// lookupsPerHour, so staff, booking notices and portal codes on the same account keep some turns.
export const BACKGROUND_LOOKUPS_PER_HOUR = 25;
