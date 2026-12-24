// A Zalo profile from zca `getUserInfo` (S15-09, ADR 0003 M14): the customer's phone (only a friend
// or a contact has one; a stranger has none) and Zalo's globalId (not the per-account uid). Pure: no
// I/O, never throws, never logs. The phone is a full number (invariant 7): it only leaves through
// the caller's own result, never through an error, a log or a report.
import { normalizePhone, normalizeZaloAvatarUrl, normalizeZaloDisplayName } from '@spamkt/shared';

export interface ZaloProfile {
  /** E.164 (`+84…`), or null: none given (a stranger) or not a phone number. */
  phone: string | null;
  globalId: string | null;
  /** S26-01: a clean Zalo CDN https URL or null; read on its own, never logged. */
  avatarUrl: string | null;
  /** Zalo's display name (displayName, then zaloName), trimmed and bounded, or null. */
  displayName: string | null;
}

const GLOBAL_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Zalo's `phoneNumber` (`84…`, sometimes `0…` or spaced) as E.164, or null. */
export function zaloPhoneToE164(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  let e164: string;
  if (/^84\d{9,10}$/.test(digits)) e164 = `+${digits}`;
  else if (/^0\d{9,10}$/.test(digits)) e164 = `+84${digits.slice(1)}`;
  else return null;
  return normalizePhone(e164) ?? null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * The profile of `uid` in a `getUserInfo` answer (`changed_profiles`, keyed loosely, matched on
 * `userId`), or null when the answer has none for it.
 */
export function parseZaloProfile(raw: unknown, uid: string): ZaloProfile | null {
  try {
    if (!isObject(raw)) return null;
    const profiles = raw['changed_profiles'];
    if (!isObject(profiles)) return null;
    const entry = Object.values(profiles).find(
      (p): p is Record<string, unknown> =>
        isObject(p) && typeof p['userId'] === 'string' && p['userId'] === uid,
    );
    if (!entry) return null;
    const globalId = entry['globalId'];
    let avatarUrl: string | null = null;
    try {
      avatarUrl = normalizeZaloAvatarUrl(entry['avatar']);
    } catch {
      // A throwing avatar getter costs only the avatar; phone and globalId are kept.
    }
    let displayName: string | null = null;
    for (const key of ['displayName', 'zaloName']) {
      try {
        displayName = normalizeZaloDisplayName(entry[key]);
      } catch {
        displayName = null;
      }
      if (displayName !== null) break;
    }
    return {
      phone: zaloPhoneToE164(entry['phoneNumber']),
      globalId: typeof globalId === 'string' && GLOBAL_ID.test(globalId) ? globalId : null,
      avatarUrl,
      displayName,
    };
  } catch {
    // A hostile answer (a throwing getter): no profile, and its error (maybe the phone) is dropped.
    return null;
  }
}

export interface UidProfile {
  uid: string;
  profile: ZaloProfile;
}

/**
 * The profiles of `uids` in one `getUserInfo` answer (S29-01). Zalo splits them between
 * `changed_profiles` and `unchanged_profiles`, keyed `uid` or `uid_0`. Null: the answer has neither
 * map, so nothing can be said about any uid.
 */
export function parseZaloProfiles(raw: unknown, uids: readonly string[]): UidProfile[] | null {
  try {
    if (!isObject(raw)) return null;
    const maps = [raw['unchanged_profiles'], raw['changed_profiles']].filter(isObject);
    if (maps.length === 0) return null;
    const entries = new Map<string, unknown>();
    for (const map of maps) {
      for (const [key, entry] of Object.entries(map)) {
        if (!isObject(entry)) continue;
        const userId = typeof entry['userId'] === 'string' ? entry['userId'] : key.split('_')[0]!;
        entries.set(userId, entry);
      }
    }
    return uids.flatMap((uid) => {
      const entry = entries.get(uid);
      if (!isObject(entry)) return [];
      const profile = parseZaloProfile({ changed_profiles: { e: { ...entry, userId: uid } } }, uid);
      return profile ? [{ uid, profile }] : [];
    });
  } catch {
    return null; // a hostile answer: no error text survives (it may carry a phone)
  }
}
