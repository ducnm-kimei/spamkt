// Zalo system accounts (for example the "Zalo" account that sends "login on computer" notices) are
// not customers. They share one `globalId` across every Zalo account (A17), unlike the per-account
// uid, so the globalId is the only stable key. Such a contact never becomes a customer, never opens
// a conversation, never receives a message (chat, system or campaign) and is never a campaign
// recipient. A new entry is a code change on purpose: it is a platform-wide rule, not tenant data.
export const PLATFORM_BLOCKED_GLOBAL_IDS: readonly string[] = Object.freeze([
  // "Zalo" (official notification account), seen at doctorp and demospa on 17/12/2026.
  'SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80',
]);

export const isPlatformBlockedGlobalId = (globalId: string | null | undefined): boolean =>
  globalId !== null && globalId !== undefined && PLATFORM_BLOCKED_GLOBAL_IDS.includes(globalId);
