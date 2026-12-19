// Where the customer returns after signing in or registering, and the PII-free booking draft kept
// in sessionStorage while they verify their phone. Both values come from outside the app (a URL
// query and browser storage), so each is validated before use.

export const RETURN_PARAM = 'tiep-tuc';
export const RETURN_ALLOW = [
  '/',
  '/lieu-trinh',
  '/lich-hen',
  '/tai-khoan',
  '/dat-lich',
  '/don-hang',
];

function hasUnsafeChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

/** Only an allow-listed path inside this app survives; query and hash are dropped. */
export function safeReturnPath(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '/';
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  if (hasUnsafeChar(value)) return '/';
  let url: URL;
  try {
    url = new URL(value, 'http://app.invalid');
  } catch {
    return '/';
  }
  if (url.origin !== 'http://app.invalid') return '/';
  const path = url.pathname;
  if (!path.startsWith('/') || path.startsWith('//') || hasUnsafeChar(path)) return '/';
  if (!RETURN_ALLOW.includes(path)) return '/';
  return path;
}

export const DRAFT_KEY = 'khach:booking-draft:v1';
export const DRAFT_TTL_MS = 24 * 3600 * 1000;

export interface BookingDraftInput {
  branchId?: string | null;
  serviceId?: string | null;
  startsAt?: string | null;
}

export interface BookingDraft {
  branchId?: string;
  serviceId?: string;
  startsAt?: string;
  savedAt: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STARTS_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function pickFields(source: Record<string, unknown>): Omit<BookingDraft, 'savedAt'> {
  const picked: Omit<BookingDraft, 'savedAt'> = {};
  if (typeof source.branchId === 'string' && UUID.test(source.branchId)) {
    picked.branchId = source.branchId;
  }
  if (typeof source.serviceId === 'string' && UUID.test(source.serviceId)) {
    picked.serviceId = source.serviceId;
  }
  if (typeof source.startsAt === 'string' && STARTS_AT.test(source.startsAt)) {
    picked.startsAt = source.startsAt;
  }
  return picked;
}

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function discard(store: Storage): null {
  try {
    store.removeItem(DRAFT_KEY);
  } catch {
    // Storage may be blocked; there is nothing else to clear.
  }
  return null;
}

export function saveDraft(draft: BookingDraftInput, now: number = Date.now()): void {
  try {
    const store = sessionStore();
    if (store === null) return;
    const picked = pickFields(draft as unknown as Record<string, unknown>);
    const body: Record<string, unknown> = { v: 1 };
    if (picked.branchId !== undefined) body.branchId = picked.branchId;
    if (picked.serviceId !== undefined) body.serviceId = picked.serviceId;
    if (picked.startsAt !== undefined) body.startsAt = picked.startsAt;
    body.savedAt = now;
    store.setItem(DRAFT_KEY, JSON.stringify(body));
  } catch {
    // Blocked or full storage: the draft is optional, so saving is a no-op.
  }
}

export function loadDraft(now: number = Date.now()): BookingDraft | null {
  try {
    const store = sessionStore();
    if (store === null) return null;
    const raw = store.getItem(DRAFT_KEY);
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return discard(store);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return discard(store);
    }
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1) return discard(store);
    const savedAt = record.savedAt;
    if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return discard(store);
    if (now - savedAt >= DRAFT_TTL_MS) return discard(store);
    return { ...pickFields(record), savedAt };
  } catch {
    return null;
  }
}

export function clearDraft(): void {
  try {
    const store = sessionStore();
    if (store !== null) store.removeItem(DRAFT_KEY);
  } catch {
    // Blocked storage: nothing to clear.
  }
}
