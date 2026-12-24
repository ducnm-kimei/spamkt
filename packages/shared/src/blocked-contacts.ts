// Zalo system accounts (the "Zalo" account that sends "login on computer" notices) and the pages
// that only broadcast (news, weather, brands) are not customers. They share one `globalId` across
// every Zalo account (A17), unlike the per-account uid, so the globalId is the only stable key. Such
// a contact never becomes a customer, never opens a conversation, never receives a message (chat,
// system or campaign) and is never a campaign recipient. A new entry is a code change on purpose: it
// is a platform-wide rule, not tenant data.
export const PLATFORM_BLOCKED_GLOBAL_IDS: readonly string[] = Object.freeze([
  // "Zalo" (official notification account), seen at doctorp and demospa on 17/12/2026.
  'SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80',
  // Pages (Official Accounts) seen at demospa on 24/12/2026, each on two or more of its accounts.
  'VT5FKOEG1MFULKNHHL9UB9NJJFR71600', // Báo Mới
  'PRC36OV62ISTPP5MNDVLQAGDR1UQCV00', // Thời Tiết
  'ELIAJORPNV846UO44HCFP89GAFAE16O0', // Golden Gate Rewards
  '55VS67PAF3O10A2VEV5NDCFOSQGKQ6O0', // HaoChi Dimsum Taipei
  'J4D1RJ39VJ656QOS6G7P8T8EVD6TNAO0', // Nhà Thuốc Long Châu
  'O8N80DO498F3S1IRB78J8V9ESTCRD480', // VIB trên Zalo
  'RUSKF9TRHEI83EA2SQR422VL2A4EU2G0', // Highlands Coffee
]);

export const isPlatformBlockedGlobalId = (globalId: string | null | undefined): boolean =>
  globalId !== null && globalId !== undefined && PLATFORM_BLOCKED_GLOBAL_IDS.includes(globalId);
