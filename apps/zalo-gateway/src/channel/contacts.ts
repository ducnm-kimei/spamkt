// S15-15: bounded discovery from untrusted SDK answers. Only allowlisted fields survive; no logs or
// SDK runtime imports. A friend's phone is a full number (invariant 7): only in the snapshot, never logged. All I/O, including the gap between calls, comes from the caller.
import { normalizeZaloAvatarUrl } from '@spamkt/shared';
import { zaloPhoneToE164 } from './profile.js';

// One request with the SDK's own default size: paging by 200 stopped at 400 friends on live accounts.
export const FRIEND_PAGE_SIZE = 20_000;
export const FRIEND_MAX_PAGES = 1;
/** An answer of exactly this many may be a provider cap, so it never proves the list is complete. */
export const FRIEND_SUSPECT_COUNT = 400;
export const ALIAS_PAGE_SIZE = 100;
// 20,000 aliases, as many as the friend list: a loop bound, not a business cap (50 pages cut a live
// account off at 5,000).
export const ALIAS_MAX_PAGES = 200;
export const GROUP_MAX = 5000;
export const GROUP_INFO_BATCH = 50;
export const CONTACT_CALL_GAP_MS = 1000;
/** Owner decision 10/12/2026: one group history pull (getCloudMessage pages up to 200) per group, once (S15-15d). */
export const GROUP_HISTORY_COUNT = 200;

export type ContactUser = {
  kind: 'user';
  externalId: string;
  displayName: string | null;
  /** S29-01: Zalo alias (tên gợi nhớ) for this account, or null when the alias list says none.
   * Absent means the alias list was unavailable (keep any stored alias). */
  aliasName?: string | null;
  globalId: string | null;
  isFriend: boolean;
  /** Zalo's `accountStatus`; absent when the friend list gives none (a stored one is then kept). */
  accountStatus?: number;
  /** E.164, absent when the friend list gives none (a stored phone is then kept). */
  phone?: string;
  /** S26-01: a clean Zalo CDN https URL (normalizeZaloAvatarUrl) or null; never logged. */
  avatarUrl: string | null;
};
export type ContactGroup = {
  kind: 'group';
  externalId: string;
  displayName: string | null;
  memberCount: number | null;
  avatarUrl: string | null;
};
export type ContactSnapshot = {
  users: ContactUser[];
  groups: ContactGroup[];
  usersComplete: boolean;
  /** S29-01: the alias list was asked for but not read in full, so rows of people who are not
   * friends must not be marked gone (friends still are). */
  aliasesIncomplete?: true;
  groupsComplete: boolean;
  dropped: number;
};

export const CONTACT_ID = /^[0-9A-Za-z_-]{1,64}$/;
export const CONTACT_GLOBAL_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const CONTACT_NAME_MAX = 200; // code points
export const CONTACT_MEMBER_COUNT_MAX = 2_147_483_647; // PostgreSQL integer
const ID = CONTACT_ID;
const GLOBAL_ID = CONTACT_GLOBAL_ID;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const hasNul = (v: unknown): boolean => typeof v === 'string' && v.includes('\u0000');
const name = (v: unknown): string | null => {
  if (typeof v !== 'string' || hasNul(v)) return null;
  const trimmed = v.trim();
  const length = [...trimmed].length;
  return length >= 1 && length <= CONTACT_NAME_MAX ? trimmed : null;
};

/**
 * The first usable avatar URL among `keys` of an untrusted entry. Each key is read on its own, so a
 * throwing getter costs only that key (never the contact); the URL is validated, never logged.
 */
function avatarOf(item: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    try {
      const url = normalizeZaloAvatarUrl(item[key]);
      if (url !== null) return url;
    } catch {
      // A hostile getter: try the next key; its error text is dropped.
    }
  }
  return null;
}

/** The friend's phone, read on its own: a throwing getter costs only the phone, never the contact. */
function phoneOf(item: Record<string, unknown>): string | null {
  try {
    return zaloPhoneToE164(item['phoneNumber']);
  } catch {
    return null; // its error text may carry the phone
  }
}

export function parseFriends(raw: unknown): {
  users: ContactUser[];
  dropped: number;
  invalidEntries: number;
  count: number;
} {
  const users = new Map<string, ContactUser>();
  let dropped = 0;
  let invalidEntries = 0; // Missing rows invalidate completeness; discarded names do not.
  if (!Array.isArray(raw)) return { users: [], dropped, invalidEntries, count: 0 };
  for (const item of raw) {
    try {
      if (!isObject(item)) {
        dropped++;
        invalidEntries++;
        continue;
      }
      const id = item['userId'];
      if (typeof id !== 'string' || !ID.test(id)) {
        dropped++;
        invalidEntries++;
        continue;
      }
      if (users.has(id)) continue;
      const globalId = item['globalId'];
      const rawName = item['displayName'];
      const displayName = name(rawName);
      const fallback = displayName === null ? item['zaloName'] : undefined;
      if (hasNul(rawName) || hasNul(fallback)) dropped++;
      const phone = phoneOf(item);
      const status = item['accountStatus'];
      const accountStatus =
        typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 32_767
          ? status
          : undefined;
      users.set(id, {
        kind: 'user',
        externalId: id,
        displayName: displayName ?? name(fallback),
        globalId: typeof globalId === 'string' && GLOBAL_ID.test(globalId) ? globalId : null,
        isFriend: item['isFr'] === 1,
        ...(accountStatus === undefined ? {} : { accountStatus }),
        ...(phone === null ? {} : { phone }),
        avatarUrl: avatarOf(item, ['avatar']),
      });
    } catch {
      dropped++; // A throwing getter's text may contain a phone; never retain it.
      invalidEntries++;
    }
  }
  return { users: [...users.values()], dropped, invalidEntries, count: raw.length };
}

/** Parse one getAliasList page: only allowlisted userId/alias fields survive. */
export function parseAliases(raw: unknown): {
  aliases: Map<string, string>;
  count: number;
  invalid: number;
} | null {
  try {
    if (!isObject(raw)) return null;
    const items = raw['items'];
    if (!Array.isArray(items)) return null;
    const aliases = new Map<string, string>();
    let invalid = 0;
    for (const item of items) {
      try {
        if (!isObject(item)) {
          invalid++;
          continue;
        }
        const id = item['userId'];
        if (typeof id !== 'string' || !ID.test(id)) {
          invalid++;
          continue;
        }
        const rawAlias = item['alias'];
        if (
          rawAlias === undefined ||
          rawAlias === null ||
          (typeof rawAlias === 'string' && rawAlias.trim() === '')
        )
          continue;
        const alias = name(rawAlias);
        if (alias === null) {
          invalid++;
          continue;
        }
        if (!aliases.has(id)) aliases.set(id, alias);
      } catch {
        invalid++; // hostile getter: drop this row without exposing its text
      }
    }
    return { aliases, count: items.length, invalid };
  } catch {
    return null;
  }
}

function groupIdList(raw: unknown): { ids: string[]; complete: boolean } | null {
  try {
    if (!isObject(raw)) return null;
    const map = raw['gridVerMap'];
    if (!isObject(map)) return null;
    const keys = Object.keys(map);
    const ids = keys.filter((id) => ID.test(id));
    return {
      ids: ids.slice(0, GROUP_MAX),
      complete: ids.length > 0 && ids.length === keys.length && ids.length <= GROUP_MAX,
    };
  } catch {
    return null;
  }
}

export const parseGroupIds = (raw: unknown): string[] | null => groupIdList(raw)?.ids ?? null;

function groupDetails(raw: unknown): { groups: ContactGroup[]; dropped: number } | null {
  try {
    if (!isObject(raw)) return null;
    const map = raw['gridInfoMap'];
    if (!isObject(map)) return null;
    const groups: ContactGroup[] = [];
    let dropped = 0;
    for (const [id, item] of Object.entries(map)) {
      if (!ID.test(id) || !isObject(item) || item['groupId'] !== id) return null;
      const count = item['totalMember'];
      const rawName = item['name'];
      if (hasNul(rawName)) dropped++;
      groups.push({
        kind: 'group',
        externalId: id,
        displayName: name(rawName),
        memberCount:
          typeof count === 'number' &&
          Number.isInteger(count) &&
          count >= 0 &&
          count <= CONTACT_MEMBER_COUNT_MAX
            ? count
            : null,
        avatarUrl: avatarOf(item, ['avt', 'fullAvt']),
      });
    }
    return { groups, dropped };
  } catch {
    return null;
  }
}

export function parseGroupInfo(raw: unknown): ContactGroup[] | null {
  return groupDetails(raw)?.groups ?? null;
}

/**
 * The three port calls discovery makes. The zca port satisfies it structurally (zca-adapter.ts passes
 * its port, so a signature drift fails the typecheck there); declared here instead of imported so
 * this pure module, which ipc.ts imports, never reaches the zca port or the SDK (invariant 5).
 */
export interface ContactSource {
  friendsPage(page: number, count: number): Promise<unknown>;
  aliasesPage?(page: number, count: number): Promise<unknown>;
  /** False when the SDK in use has no getAliasList: skip aliases without a wasted call gap. */
  aliasesAvailable?(): boolean;
  groupIds(): Promise<unknown>;
  groupInfo(ids: string[]): Promise<unknown>;
}

// This module imports nothing, so it matches a ZcaPortError by name and code. Only contacts_failed
// permits partial discovery; every other port error stops collection and is rethrown unchanged.
const rethrowPortError = (error: unknown): void => {
  if (
    error instanceof Error &&
    error.name === 'ZcaPortError' &&
    'code' in error &&
    error.code !== 'contacts_failed'
  ) {
    throw error;
  }
};

export async function collectContacts(
  source: ContactSource,
  {
    sleep,
    pageSize = FRIEND_PAGE_SIZE,
    maxPages = FRIEND_MAX_PAGES,
  }: { sleep: (ms: number) => Promise<void>; pageSize?: number; maxPages?: number },
): Promise<ContactSnapshot> {
  const users = new Map<string, ContactUser>();
  const groups = new Map<string, ContactGroup>();
  let usersComplete = false;
  // The whole list was read, even when it is empty (which never marks anyone gone).
  let friendsReadToEnd = false;
  let groupsComplete = false;
  let dropped = 0;
  let invalidUsers = 0;
  let called = false;
  const call = async (run: () => Promise<unknown>): Promise<unknown> => {
    if (called) await sleep(CONTACT_CALL_GAP_MS);
    called = true;
    return run();
  };
  try {
    for (let page = 1; page <= maxPages; page++) {
      const raw = await call(() => source.friendsPage(page, pageSize));
      if (!Array.isArray(raw)) break;
      const parsed = parseFriends(raw);
      dropped += parsed.dropped;
      invalidUsers += parsed.invalidEntries;
      for (const user of parsed.users) {
        if (!users.has(user.externalId)) users.set(user.externalId, user);
      }
      if (parsed.count !== pageSize) {
        friendsReadToEnd =
          parsed.count < pageSize && parsed.count !== FRIEND_SUSPECT_COUNT && invalidUsers === 0;
        usersComplete = friendsReadToEnd && users.size > 0;
        break;
      }
    }
  } catch (error) {
    rethrowPortError(error);
  }
  // S29-01: Zalo friend aliases (best effort; a failure keeps stored aliases, never users).
  const aliases = new Map<string, string>();
  let aliasesComplete = false;
  const aliasesAsked = source.aliasesPage !== undefined && (source.aliasesAvailable?.() ?? true);
  if (aliasesAsked && source.aliasesPage) {
    try {
      let invalidAliases = 0;
      for (let page = 1; page <= ALIAS_MAX_PAGES; page++) {
        const parsed = parseAliases(await call(() => source.aliasesPage!(page, ALIAS_PAGE_SIZE)));
        if (!parsed) break;
        invalidAliases += parsed.invalid;
        for (const [id, alias] of parsed.aliases) if (!aliases.has(id)) aliases.set(id, alias);
        if (parsed.count < ALIAS_PAGE_SIZE) {
          aliasesComplete = parsed.count < ALIAS_PAGE_SIZE && invalidAliases === 0;
          break;
        }
      }
    } catch {
      // Alias is enrichment only: keep the friend snapshot and any partial aliases.
    }
  }
  for (const user of users.values()) {
    if (aliasesComplete) user.aliasName = aliases.get(user.externalId) ?? null;
    else {
      const alias = aliases.get(user.externalId);
      if (alias !== undefined) user.aliasName = alias;
    }
  }
  // S29-01: a spa can name someone who is not a friend. Only with a complete friend list, so a
  // missed friend is never written back as a non-friend.
  if (friendsReadToEnd) {
    for (const [externalId, aliasName] of aliases) {
      if (users.has(externalId)) continue;
      users.set(externalId, {
        kind: 'user',
        externalId,
        displayName: null,
        aliasName,
        globalId: null,
        isFriend: false,
        avatarUrl: null,
      });
    }
  }
  try {
    const list = groupIdList(await call(() => source.groupIds()));
    if (list) {
      groupsComplete = list.complete;
      for (let i = 0; i < list.ids.length; i += GROUP_INFO_BATCH) {
        const ids = list.ids.slice(i, i + GROUP_INFO_BATCH);
        const parsed = groupDetails(await call(() => source.groupInfo(ids)));
        if (!parsed) {
          groupsComplete = false;
          break;
        }
        dropped += parsed.dropped;
        for (const group of parsed.groups) {
          if (ids.includes(group.externalId) && !groups.has(group.externalId)) {
            groups.set(group.externalId, group);
          }
        }
        if (ids.some((id) => !groups.has(id))) groupsComplete = false;
      }
    }
  } catch (error) {
    rethrowPortError(error);
    groupsComplete = false;
  }
  return {
    users: [...users.values()],
    groups: [...groups.values()],
    usersComplete,
    ...(aliasesAsked && !aliasesComplete ? { aliasesIncomplete: true as const } : {}),
    groupsComplete: groupsComplete && groups.size > 0,
    dropped,
  };
}
