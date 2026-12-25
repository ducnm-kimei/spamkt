'use client';
// S34-03b; US-CUS-21; invariants 2, 6, 7: "Nhắn Zalo" on the customer profile. The POSTs are called
// from press handlers (no query or mutation, so nothing retries them or caches the lookupId); a
// lookup spends the account's quota and only ever runs when the user presses the button. Every open,
// an existing thread included, goes through `POST /customers/{id}/conversations`: only the server
// checks visibility, sets the sale and writes the audit (permissions.md §7.1 2i).
import type { components } from '@/lib/api/schema';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useMe } from '@/lib/auth/use-me';
import {
  canMessageZalo,
  useZaloAction,
  zaloErrorKey,
  type ZaloErrorKey,
} from '@/lib/customers/zalo-outreach';
import { CUSTOMER_KEYS } from '@/lib/inbox/customer';
import { ZaloAccountPicker, ZaloFoundPerson } from './zalo-parts';

type Account = components['schemas']['CustomerZaloAccountDto'];
type Lookup = components['schemas']['CustomerZaloLookupResultDto'];
type Action = ReturnType<typeof useZaloAction>;

export function ZaloMessageButton({
  customerId,
  hasPhone,
}: Readonly<{ customerId: string; hasPhone: boolean }>) {
  const t = useTranslations('customers.zaloOutreach');
  const me = useMe();
  const action = useZaloAction();
  const [open, setOpen] = useState(false);
  if (!me.data || !canMessageZalo(me.data)) return null;
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        {t('button')}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!action.busy) setOpen(next);
        }}
        dismissible={!action.busy}
        title={t('title')}
      >
        {open ? (
          <ZaloMessageForm
            customerId={customerId}
            hasPhone={hasPhone}
            action={action}
            onDone={() => setOpen(false)}
          />
        ) : null}
      </Dialog>
    </>
  );
}

function ZaloMessageForm({
  customerId,
  hasPhone,
  action,
  onDone,
}: Readonly<{ customerId: string; hasPhone: boolean; action: Action; onDone: () => void }>) {
  const t = useTranslations('customers.zaloOutreach');
  const session = useAuthSession();
  const router = useRouter();
  const client = useQueryClient();
  const [picked, setPicked] = useState<string | null>(null);
  const [result, setResult] = useState<Lookup | null>(null);
  const [error, setError] = useState<ZaloErrorKey | null>(null);
  const accounts = useQuery({
    queryKey: ['customers', 'zalo-accounts', customerId],
    queryFn: () =>
      unwrap(
        session.api().GET('/customers/{id}/zalo-accounts', {
          params: { path: { id: customerId } },
        }),
      ),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  if (accounts.isPending) return <p role="status">{t('loading')}</p>;
  if (accounts.isError)
    return (
      <div className="flex flex-col items-start gap-3">
        <Notice tone="danger" live>
          {t('loadError')}
        </Notice>
        <Button variant="outline" onClick={() => void accounts.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  const items = accounts.data.items;
  if (items.length === 0) return <p>{t('empty')}</p>;

  const blockedBy = (account: Account) => {
    if (account.needsReconnect && account.reach !== 'conversation') return 'reconnect';
    if (account.reach === 'unknown' && !hasPhone) return 'noPhone';
    return null;
  };
  const usable = items.filter((account) => blockedBy(account) === null);
  const selected =
    usable.find((account) => account.channelAccountId === picked) ??
    (usable.length === 1 ? usable[0] : undefined);

  const go = (conversationId: string) => {
    router.push(`/hop-chat/${conversationId}`);
    onDone();
  };
  const submit = (fn: () => Promise<void>) =>
    void action.run(async () => {
      setError(null);
      try {
        await fn();
      } catch (failure) {
        setError(zaloErrorKey(failure));
      }
    });
  // Opening may create the thread and set the sale. The prefix, not one id: the profile is cached
  // under the route id, which differs from `customerId` after a merge.
  const refreshProfile = () =>
    void client.invalidateQueries({ queryKey: CUSTOMER_KEYS.summary(customerId).slice(0, -1) });
  const openConversation = async (channelAccountId: string) => {
    const opened = await unwrap(
      session.api().POST('/customers/{id}/conversations', {
        params: { path: { id: customerId } },
        body: { channelAccountId },
      }),
    );
    refreshProfile();
    go(opened.conversationId);
  };
  const start = (account: Account) => {
    const { channelAccountId } = account;
    submit(async () => {
      if (account.reach !== 'unknown') return openConversation(channelAccountId);
      setResult(null);
      const found = await unwrap(
        session.api().POST('/customers/zalo-lookups', {
          body: { channelAccountId, customerId },
        }),
      );
      if (found.status === 'known') return openConversation(channelAccountId);
      setResult(found);
    });
  };
  const confirm = (lookupId: string) =>
    submit(async () => {
      try {
        const confirmed = await unwrap(
          session.api().POST('/customers/zalo-lookups/confirm', { body: { lookupId } }),
        );
        refreshProfile();
        go(confirmed.conversationId);
      } catch (failure) {
        const key = zaloErrorKey(failure);
        if (key === 'expired' || key === 'gone') setResult(null);
        throw failure;
      }
    });

  const lookupId = result?.status === 'found' ? result.lookupId : null;
  const primary =
    selected === undefined || selected.reach !== 'unknown'
      ? t('open')
      : action.busy
        ? t('searching')
        : t('lookup');
  return (
    <div className="flex flex-col gap-4">
      <ZaloAccountPicker
        options={items.map((account) => {
          const reason = blockedBy(account);
          return {
            channelAccountId: account.channelAccountId,
            displayName: account.displayName,
            note: t(`reach.${reason ?? account.reach}`),
            disabled: reason !== null,
          };
        })}
        value={selected?.channelAccountId ?? null}
        busy={action.busy}
        onChange={(channelAccountId) => {
          setPicked(channelAccountId);
          setResult(null);
          setError(null);
        }}
      />
      {selected?.reach === 'unknown' ? (
        <p className="text-xs text-ink-muted">{t('quota')}</p>
      ) : null}
      {result !== null && lookupId !== null ? (
        <>
          <ZaloFoundPerson displayName={result.displayName} avatarUrl={result.avatarUrl} />
          <p>{t('question')}</p>
        </>
      ) : null}
      {result !== null && result.status !== 'found' && result.status !== 'known' ? (
        <Notice tone="danger" live>
          {t(`status.${result.status}`)}
        </Notice>
      ) : null}
      {error !== null ? (
        <Notice tone="danger" live>
          {t(`error.${error}`)}
        </Notice>
      ) : null}
      <div className="flex justify-end">
        {lookupId !== null ? (
          <Button aria-disabled={action.busy} onClick={() => confirm(lookupId)}>
            {t('confirm')}
          </Button>
        ) : (
          <Button
            aria-disabled={action.busy || selected === undefined}
            onClick={() => {
              if (selected) start(selected);
            }}
          >
            {primary}
          </Button>
        )}
      </div>
    </div>
  );
}
