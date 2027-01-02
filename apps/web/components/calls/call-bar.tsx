'use client';
// The duty bar of the staff app (S36-05; docs/plan/in-app-calling-spec.md), on every page for who
// has call.answer: duty switch, customers waiting, pending callbacks. The server decides who rings;
// this only follows GET /calls, which the call dock keeps fresh. Only names are shown, never an id,
// a code or a phone number (invariant 7).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Phone, PhoneCall } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ApiError, unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, type Me } from '@/lib/auth/use-me';
import { requestCallBack } from '@/lib/calls/events';
import { callsKeyOf, useCalls, type CallList } from '@/lib/calls/use-calls';
import { formatTime } from '@/lib/public-booking/model';

export function CallBar({ me, tenantId }: Readonly<{ me: Me; tenantId: string | undefined }>) {
  if (!tenantId || !can(me, 'call.answer')) return null;
  // Keyed like the dock: another identity starts with nothing of the previous one.
  return <Bar key={`${tenantId}:${me.user.id}`} tenantId={tenantId} userId={me.user.id} />;
}

function Bar({ tenantId, userId }: Readonly<{ tenantId: string; userId: string }>) {
  const t = useTranslations('call');
  const session = useAuthSession();
  const client = useQueryClient();
  const callsKey = callsKeyOf(tenantId, userId);
  const { data } = useCalls(tenantId, userId);
  const refresh = () => client.invalidateQueries({ queryKey: callsKey });

  const duty = useMutation({
    mutationFn: (onDuty: boolean) => unwrap(session.api().PUT('/calls/duty', { body: { onDuty } })),
    onSuccess: async ({ onDutyUntil }) => {
      // A read already under way may still carry the previous duty.
      await client.cancelQueries({ queryKey: callsKey });
      client.setQueryData<CallList>(callsKey, (old) => (old ? { ...old, onDutyUntil } : old));
      void refresh();
    },
  });
  const settle = useMutation({
    mutationFn: async (id: string) => {
      const { error, response } = await session
        .api()
        .POST('/calls/{id}/callback/done', { params: { path: { id } } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    // Also after a failure: someone else may have settled it. Pending until the list is read again.
    onSettled: refresh,
  });

  if (!data?.enabled) return null;
  const { onDutyUntil, waiting, callbacks } = data;
  const onDuty = onDutyUntil !== null;

  return (
    <section
      aria-label={t('bar.title')}
      className="mx-auto w-full max-w-[1720px] shrink-0 px-[34px] pt-3 text-sm min-[761px]:max-[1350px]:px-[25px]"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          variant="outline"
          className="min-h-11"
          aria-pressed={onDuty}
          // Not `disabled`: the focus must stay here while the server answers.
          aria-disabled={duty.isPending}
          onClick={() => duty.mutate(!onDuty)}
        >
          {onDuty ? <PhoneCall aria-hidden="true" /> : <Phone aria-hidden="true" />}
          {onDuty ? t('bar.dutyOn') : t('bar.dutyOff')}
        </Button>
        {onDutyUntil !== null ? (
          <>
            <span className="font-medium">
              {t('bar.dutyUntil', { time: formatTime(onDutyUntil) })}
            </span>
            <span className="text-ink-muted">{t('bar.keepOpen')}</span>
          </>
        ) : null}
        {/* Always mounted: a live region must exist before its text changes. */}
        <p role="status" className="font-medium">
          {waiting > 0 ? t('bar.waiting', { count: waiting }) : null}
          {waiting > 0 && !onDuty ? (
            <span className="font-normal text-ink-muted"> {t('bar.turnOnHint')}</span>
          ) : null}
        </p>
        {duty.isError ? (
          <p role="alert" className="text-danger">
            {t('bar.dutyFailed')}
          </p>
        ) : null}
        {callbacks.length > 0 ? (
          <details className="min-w-0 open:basis-full">
            <summary className="min-h-11 w-fit cursor-pointer rounded-control py-3 font-medium focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand">
              {t('bar.callbacks', { count: callbacks.length })}
            </summary>
            {/* Bounded: the bar also sits above the inbox, which has a fixed height. */}
            <ul className="max-h-[40dvh] divide-y divide-line overflow-y-auto rounded-control border border-line bg-surface-raised px-3">
              {callbacks.map((call) => {
                const name = call.customerName ?? t('unknownCustomer');
                return (
                  <li key={call.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                    <span className="min-w-0 flex-1 basis-40 truncate font-medium">{name}</span>
                    <time dateTime={call.createdAt} className="text-ink-muted">
                      {formatTime(call.createdAt)}
                    </time>
                    <Button
                      variant="outline"
                      className="min-h-11"
                      aria-label={`${t('bar.callBack')}: ${name}`}
                      onClick={() => requestCallBack(call.id)}
                    >
                      {t('bar.callBack')}
                    </Button>
                    <Button
                      variant="ghost"
                      className="min-h-11"
                      aria-label={`${t('bar.callbackDone')}: ${name}`}
                      aria-disabled={settle.isPending}
                      onClick={() => settle.mutate(call.id)}
                    >
                      {t('bar.callbackDone')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </details>
        ) : null}
        {settle.isError ? (
          <p role="alert" className="text-danger">
            {t('bar.callbackFailed')}
          </p>
        ) : null}
      </div>
    </section>
  );
}
