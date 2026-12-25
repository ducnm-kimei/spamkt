'use client';
// S34-03b; US-CUS-21; invariants 2, 6, 7: shared rules of "Nhắn Zalo". The buttons only mirror what
// the API checks again. A lookup spends the account's shared 30/hour quota, so it runs from a press
// only, one at a time, never retried; its lookupId stays in component state.
import {
  CHAT_SEND_ERROR_CODES,
  CUSTOMER_ERROR_CODES,
  CUSTOMER_OUTREACH_ERROR_CODES,
} from '@spamkt/shared';
import { useRef, useState } from 'react';
import { ApiError } from '@/lib/api/client';
import { can, type Me } from '@/lib/auth/use-me';

export const canMessageZalo = (me: Pick<Me, 'permissions'>): boolean =>
  can(me, 'customer.view') &&
  can(me, 'chat.send') &&
  (can(me, 'chat.view') || can(me, 'chat.queue'));

/** S34-03c: a lookup by phone may create a customer, so it also needs edit and a wide view. */
export const canLookupNewPhone = (me: Pick<Me, 'permissions'>): boolean => {
  const view = me.permissions['customer.view'];
  return canMessageZalo(me) && can(me, 'customer.edit') && Boolean(view?.all || view?.assigned);
};

const CODE_KEYS = {
  [CUSTOMER_OUTREACH_ERROR_CODES.ZALO_LOOKUP_EXPIRED]: 'expired',
  [CUSTOMER_OUTREACH_ERROR_CODES.ZALO_IDENTITY_CONFLICT]: 'conflict',
  [CUSTOMER_OUTREACH_ERROR_CODES.ZALO_IDENTITY_UNKNOWN]: 'identityUnknown',
  [CUSTOMER_OUTREACH_ERROR_CODES.CUSTOMER_PHONE_MISSING]: 'noPhone',
  [CUSTOMER_ERROR_CODES.PHONE_EXISTS]: 'phoneExists',
  [CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_DISCONNECTED]: 'disconnected',
  [CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED]: 'removed',
} as const;
const STATUS_KEYS = { 400: 'phoneInvalid', 403: 'forbidden', 404: 'gone' } as const;

export type ZaloErrorKey =
  | (typeof CODE_KEYS)[keyof typeof CODE_KEYS]
  | (typeof STATUS_KEYS)[keyof typeof STATUS_KEYS]
  | 'generic';

export function zaloErrorKey(error: unknown): ZaloErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  return (
    (CODE_KEYS as Partial<Record<string, ZaloErrorKey>>)[error.code] ??
    (STATUS_KEYS as Partial<Record<number, ZaloErrorKey>>)[error.status] ??
    'generic'
  );
}

/** One request at a time: the ref is taken before the first await, so a double press is ignored. */
export function useZaloAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await fn();
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
}
