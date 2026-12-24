'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { notFound } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { customerLabel } from '@/lib/appointments/customer-label';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { AppointmentConsumption } from './appointment-consumption';
import { AppointmentDecisionDialog } from './decision-dialogs';
import { ApiError } from '@/lib/api/client';
import {
  appointmentActionLabel,
  appointmentActions,
  appointmentErrorKey,
  appointmentReasonKey,
  type AppointmentDetail,
  useAppointment,
  useAppointmentMutation,
} from '@/lib/appointments/detail';

const time = (value: string) =>
  new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(value));
export function AppointmentSheet({
  id,
  onClose,
  onEdit,
  branches,
}: Readonly<{
  id: string;
  onClose: () => void;
  onEdit?: (appointment: AppointmentDetail) => void;
  branches?: readonly { id: string; name: string }[];
}>) {
  const t = useTranslations('appointments.detail');
  const appointmentText = useTranslations('appointments');
  const { toast } = useToast();
  const query = useAppointment(id);
  const [decision, setDecision] = useState<
    'confirm' | 'propose' | 'reject' | 'cancel' | 'delete' | null
  >(null);
  const mutation = useAppointmentMutation(id);
  const forbidden = query.isError && appointmentErrorKey(query.error) === 'forbidden';
  useEffect(() => {
    if (forbidden) {
      toast({ title: t('errors.forbidden'), kind: 'error' });
      onClose();
    }
  }, [forbidden, onClose, t, toast]);
  if (query.isPending)
    return (
      <Dialog open title={t('loading')} onOpenChange={(open) => !open && onClose()}>
        <p role="status">{t('loading')}</p>
      </Dialog>
    );
  if (query.isError && query.error instanceof ApiError && query.error.status === 404) notFound();
  if (query.isError || !query.data)
    return (
      <Dialog open title={t('errorTitle')} onOpenChange={(open) => !open && onClose()}>
        <Notice tone="danger">{t('loadError')}</Notice>
        <Button variant="outline" onClick={() => void query.refetch()}>
          {t('retry')}
        </Button>
      </Dialog>
    );
  const appointment = query.data;
  const branchName = branches?.find((branch) => branch.id === appointment.branchId)?.name;
  const actions = appointmentActions(appointment.allowedActions, Boolean(onEdit));
  const run = (
    action: Exclude<
      (typeof actions)[number],
      'confirm' | 'propose' | 'reject' | 'edit' | 'cancel' | 'delete'
    >,
  ) => {
    if (mutation.isPending) return;
    mutation.mutate(
      { action, version: appointment.version },
      {
        onError: (error) => {
          const key = appointmentErrorKey(error);
          if (key === 'forbidden') {
            toast({ title: t('errors.forbidden'), kind: 'error' });
            onClose();
          }
          if (key === 'notFound') void query.refetch();
        },
      },
    );
  };
  const status = String(appointment.status);
  return (
    <>
      <Dialog
        open
        title={appointment.serviceName}
        className="max-w-[760px]"
        onOpenChange={(open) => !open && onClose()}
        footer={
          <div className="flex flex-wrap gap-2">
            {actions.map((action) => (
              <Button
                key={action}
                disabled={mutation.isPending}
                variant={
                  action === 'reject' || action === 'cancel' || action === 'delete'
                    ? 'outline'
                    : 'default'
                }
                onClick={() =>
                  action === 'edit'
                    ? onEdit?.(appointment)
                    : action === 'confirm' ||
                        action === 'propose' ||
                        action === 'reject' ||
                        action === 'cancel' ||
                        action === 'delete'
                      ? setDecision(action)
                      : run(action)
                }
              >
                {t(`actions.${appointmentActionLabel(action)}`)}
              </Button>
            ))}
          </div>
        }
      >
        <div className="flex items-center gap-2">
          <Badge>{appointmentText(`status.${status}` as 'status.pending')}</Badge>
          {appointment.source === 'walk_in' ? (
            <Badge tone="neutral">{appointmentText('walkInBadge')}</Badge>
          ) : null}
          {appointment.customerNotNotified ? (
            <Badge tone="warning">{appointmentText('notNotified')}</Badge>
          ) : null}
        </div>
        <dl className="grid gap-2 text-sm">
          <div>
            <dt className="text-ink-muted">{t('customer')}</dt>
            <dd>
              {appointment.customer.id ? (
                <Link
                  className="text-brand underline"
                  href={`/khach-hang/${appointment.customer.id}`}
                >
                  {customerLabel(appointment.customer.name, appointmentText('unnamedCustomer'))}
                </Link>
              ) : (
                t('guest')
              )}{' '}
              {/* Like the customer profile, display the server-masked value unchanged. */}
              {appointment.contactPhoneE164 ? <span>· {appointment.contactPhoneE164}</span> : null}
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">{t('time')}</dt>
            <dd>
              {time(appointment.startsAt)} – {time(appointment.endsAt)} · {t('blockedUntil')}{' '}
              {time(appointment.blockedUntil)}
            </dd>
          </div>
          {branchName ? (
            <div>
              <dt className="text-ink-muted">{t('branch')}</dt>
              <dd>{branchName}</dd>
            </div>
          ) : null}
          <div>
            <dt className="text-ink-muted">{t('performer')}</dt>
            <dd>{appointment.performerName ?? t('unassigned')}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">{t('resource')}</dt>
            <dd>{appointment.resourceId ? t('assigned') : t('unassigned')}</dd>
          </div>
          {appointment.customerNote ? (
            <div>
              <dt className="text-ink-muted">{t('customerNote')}</dt>
              <dd className="break-words whitespace-pre-wrap">{appointment.customerNote}</dd>
            </div>
          ) : null}
          {appointment.internalNote ? (
            <div>
              <dt className="text-ink-muted">{t('internalNote')}</dt>
              <dd className="break-words whitespace-pre-wrap">{appointment.internalNote}</dd>
            </div>
          ) : null}
        </dl>
        <AppointmentConsumption
          appointment={{
            id: appointment.id,
            branchId: appointment.branchId,
            status,
            performerUserId: appointment.performerUserId,
          }}
        />
        {appointment.history.length > 0 ? (
          <section>
            <h3 className="mb-2 font-semibold">{t('history')}</h3>
            <ol className="grid gap-2 text-sm">
              {appointment.history.map((item, index) => (
                <li key={`${item.createdAt}-${index}`}>
                  {time(item.createdAt)} ·{' '}
                  {item.actorKind === 'system'
                    ? t('system')
                    : item.actorKind === 'customer'
                      ? t('guest')
                      : t('user')}{' '}
                  ·{' '}
                  {item.fromStatus
                    ? `${appointmentText(`status.${item.fromStatus}` as 'status.pending')} → `
                    : ''}
                  {appointmentText(`status.${item.toStatus}` as 'status.pending')}
                  {item.reasonCode
                    ? ` · ${t(`reasons.${appointmentReasonKey(item.reasonCode)}`)}`
                    : ''}
                </li>
              ))}
            </ol>
          </section>
        ) : null}
        {mutation.isError ? (
          <Notice tone="danger" live>
            {t(`errors.${appointmentErrorKey(mutation.error)}`)}
          </Notice>
        ) : null}
      </Dialog>
      {decision ? (
        <AppointmentDecisionDialog
          key={`${id}-${decision}`}
          mode={decision}
          appointment={appointment}
          onClose={() => {
            setDecision(null);
            void query.refetch();
          }}
        />
      ) : null}
    </>
  );
}
