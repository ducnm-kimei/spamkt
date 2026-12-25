'use client';
// S34-03c; US-CUS-22; invariants 2, 6, 7: "Tìm trên Zalo" for a phone the CRM does not have. The
// POSTs are called from press handlers only (nothing retries them or caches the lookupId); each
// lookup spends the account's quota. The phone and the lookupId stay in state and POST bodies.
import type { components } from '@/lib/api/schema';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { useZaloAction, zaloErrorKey, type ZaloErrorKey } from '@/lib/customers/zalo-outreach';
import { ZaloAccountPicker, ZaloFoundPerson } from './zalo-parts';

type Lookup = components['schemas']['CustomerZaloLookupResultDto'];
type Action = ReturnType<typeof useZaloAction>;

const NAME_MAX = 200;

export function ZaloFindDialog({
  phone,
  onClose,
}: Readonly<{ phone: string; onClose: () => void }>) {
  const t = useTranslations('customers.zaloOutreach');
  const action = useZaloAction();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !action.busy) onClose();
      }}
      dismissible={!action.busy}
      title={t('findTitle')}
    >
      <ZaloFindForm phone={phone} action={action} onDone={onClose} />
    </Dialog>
  );
}

function ZaloFindForm({
  phone,
  action,
  onDone,
}: Readonly<{ phone: string; action: Action; onDone: () => void }>) {
  const t = useTranslations('customers.zaloOutreach');
  const session = useAuthSession();
  const router = useRouter();
  const client = useQueryClient();
  const { toast } = useToast();
  const ids = { name: useId(), nameError: useId() };
  const [picked, setPicked] = useState<string | null>(null);
  const [result, setResult] = useState<Lookup | null>(null);
  const [fullName, setFullName] = useState('');
  const [nameMissing, setNameMissing] = useState(false);
  const [error, setError] = useState<ZaloErrorKey | null>(null);
  const accounts = useQuery({
    queryKey: ['customers', 'zalo-lookup-accounts'],
    queryFn: () => unwrap(session.api().GET('/customers/zalo-lookups/accounts')),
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
  if (items.length === 0) return <p>{t('noAccounts')}</p>;

  const usable = items.filter((account) => !account.needsReconnect);
  const selected =
    usable.find((account) => account.channelAccountId === picked) ??
    (usable.length === 1 ? usable[0] : undefined);
  const lookupId = result?.status === 'found' ? result.lookupId : null;

  const submit = (fn: () => Promise<void>) =>
    void action.run(async () => {
      setError(null);
      try {
        await fn();
      } catch (failure) {
        const key = zaloErrorKey(failure);
        if (key === 'expired' || key === 'gone') setResult(null);
        setError(key);
      }
    });
  const lookup = () => {
    if (!selected) return;
    const { channelAccountId } = selected;
    submit(async () => {
      setResult(null);
      const found = await unwrap(
        session.api().POST('/customers/zalo-lookups', { body: { channelAccountId, phone } }),
      );
      setFullName((found.displayName ?? '').slice(0, NAME_MAX));
      setNameMissing(false);
      setResult(found);
    });
  };
  const create = (event: FormEvent, ticket: string) => {
    event.preventDefault();
    const name = fullName.trim();
    setNameMissing(name === '');
    if (name === '') return;
    submit(async () => {
      const confirmed = await unwrap(
        session.api().POST('/customers/zalo-lookups/confirm', {
          body: { lookupId: ticket, fullName: name },
        }),
      );
      void client.invalidateQueries({ queryKey: ['customers', 'list'] });
      if (!confirmed.created) toast({ title: t('reused') });
      router.push(`/hop-chat/${confirmed.conversationId}`);
      onDone();
    });
  };
  // A phone typed here has no customer, so `known` cannot happen; it reads as a failed lookup.
  const status =
    result === null || result.status === 'found'
      ? null
      : result.status === 'known'
        ? 'failed'
        : result.status;

  return (
    <div className="flex flex-col gap-4">
      <p>
        <span className="text-ink-muted">{t('phone')}: </span>
        <span className="font-medium">{phone}</span>
      </p>
      <ZaloAccountPicker
        options={items.map((account) => ({
          channelAccountId: account.channelAccountId,
          displayName: account.displayName,
          note: account.needsReconnect ? t('reach.reconnect') : '',
          disabled: account.needsReconnect,
        }))}
        value={selected?.channelAccountId ?? null}
        busy={action.busy}
        onChange={(channelAccountId) => {
          setPicked(channelAccountId);
          setResult(null);
          setError(null);
        }}
      />
      <p className="text-xs text-ink-muted">{t('quota')}</p>
      {status !== null ? (
        <Notice tone="danger" live>
          {t(`status.${status}`)}
        </Notice>
      ) : null}
      {error !== null ? (
        <Notice tone="danger" live>
          {t(`error.${error}`)}
        </Notice>
      ) : null}
      {result !== null && lookupId !== null ? (
        <form
          noValidate
          onSubmit={(event) => create(event, lookupId)}
          className="flex flex-col gap-4"
        >
          <ZaloFoundPerson displayName={result.displayName} avatarUrl={result.avatarUrl} />
          <p>{t('question')}</p>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.name} className="text-sm font-medium">
              {t('fullName')}
            </label>
            <Input
              id={ids.name}
              value={fullName}
              maxLength={NAME_MAX}
              autoComplete="off"
              aria-required="true"
              aria-invalid={nameMissing}
              aria-describedby={nameMissing ? ids.nameError : undefined}
              onChange={(event) => setFullName(event.target.value)}
            />
            {nameMissing ? (
              <p id={ids.nameError} role="alert" className="text-sm text-danger">
                {t('nameRequired')}
              </p>
            ) : null}
          </div>
          <div className="flex justify-end">
            <Button type="submit" aria-disabled={action.busy}>
              {t('createAndMessage')}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex justify-end">
          <Button aria-disabled={action.busy || selected === undefined} onClick={lookup}>
            {action.busy ? t('searching') : t('lookup')}
          </Button>
        </div>
      )}
    </div>
  );
}
