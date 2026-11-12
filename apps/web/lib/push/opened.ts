'use client';
// S3-19a (US-PUSH-07; brainstorm §3.1; invariants 2, 7). A notification click opens
// /hop-chat/<id>?push=<kind>: the signed-in shell reports one "opened" metric for that kind
// (POST /push/opened, best effort) and strips the marker so a reload or a shared link never repeats
// it. Only the kind is sent; no id, no text.
import { PUSH_SETTING_KINDS } from '@spamkt/shared';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { useAuthSession, useAuthStatus } from '../auth/auth-provider';

export type PushSettingKind = (typeof PUSH_SETTING_KINDS)[number];

/** The query parameter the service worker adds to a click target. */
export const PUSH_OPENED_PARAM = 'push';

/** The notification kind named by the marker, or null (absent, repeated, unknown or diagnostic). */
export function openedKind(search: URLSearchParams): PushSettingKind | null {
  const values = search.getAll(PUSH_OPENED_PARAM);
  const [value] = values;
  if (values.length !== 1) return null;
  return PUSH_SETTING_KINDS.find((kind) => kind === value) ?? null;
}

/** The URL without the marker (every occurrence); other parameters keep their order. */
export function withoutOpenedParam(pathname: string, search: URLSearchParams): string {
  const rest = new URLSearchParams(search);
  rest.delete(PUSH_OPENED_PARAM);
  const query = rest.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function usePushOpenedReport(): void {
  const session = useAuthSession();
  const status = useAuthStatus();
  const router = useRouter();
  const pathname = usePathname();
  const query = useSearchParams().toString();
  const reported = useRef<string | null>(null);

  useEffect(() => {
    if (status !== 'authenticated') return;
    const search = new URLSearchParams(query);
    const kind = openedKind(search);
    if (!kind) return;
    const key = `${pathname}?${query}`;
    if (reported.current === key) return;
    reported.current = key;
    // Best effort: the result and any failure are dropped (no retry, no toast).
    void Promise.resolve(session.api().POST('/push/opened', { body: { kind } })).catch(() => {});
    router.replace(withoutOpenedParam(pathname, search), { scroll: false });
  }, [status, session, router, pathname, query]);
}
