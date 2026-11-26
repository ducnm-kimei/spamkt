'use client';

import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { can, type Me } from '@/lib/auth/use-me';
import { useCampaignErrorText } from '@/lib/campaign/errors';
import {
  canDecide,
  canSchedule,
  canSubmit,
  formatCampaignTime,
  type Campaign,
} from '@/lib/campaign/model';
import { useCampaignAction, useRejectCampaign } from '@/lib/campaign/queries';
import { useCampaignSettings } from '@/lib/campaign/settings';

type Props = Readonly<{ campaign: Campaign; me: Me }>;

export function CampaignReview({ campaign, me }: Props) {
  // Other statuses do not need the tenant settings request.
  return campaign.status === 'draft' ||
    campaign.status === 'rejected' ||
    campaign.status === 'pending_approval' ? (
    <ReviewControls campaign={campaign} me={me} />
  ) : null;
}

function ReviewControls({ campaign, me }: Props) {
  const t = useTranslations('campaign.review');
  const errorText = useCampaignErrorText();
  const settings = useCampaignSettings(can(me, 'tenant.settings'));
  const s = settings.data ?? null;
  const submitAction = useCampaignAction('submit');
  const scheduleAction = useCampaignAction('schedule');
  const approveAction = useCampaignAction('approve');
  const rejectAction = useRejectCampaign();
  const actions = [submitAction, scheduleAction, approveAction, rejectAction];
  const pending = actions.some((action) => action.isPending);
  const inFlight = useRef(false);
  const [dialog, setDialog] = useState<'approve' | 'reject' | null>(null);
  const [reason, setReason] = useState('');
  const [reasonInvalid, setReasonInvalid] = useState(false);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const reasonId = `${id}-reason`;
  const countId = `${id}-count`;
  const errorId = `${id}-error`;
  const showSubmit = canSubmit(campaign, me);
  const showSchedule = canSchedule(campaign, me, s);
  const showDecide = canDecide(campaign, me, s);
  const resetErrors = () => {
    actions.forEach((action) => action.reset());
    setReasonInvalid(false);
  };
  const callbacks = {
    onSuccess: () => setDialog(null),
    onSettled: () => {
      inFlight.current = false;
    },
  };
  const run = (request: () => void) => {
    // Mutation state updates on the next render; lock immediately against repeated clicks.
    if (inFlight.current) return;
    inFlight.current = true;
    resetErrors();
    request();
  };
  const transition = (action: typeof submitAction) =>
    run(() => action.mutate({ id: campaign.id, version: campaign.version }, callbacks));
  const openDialog = (next: 'approve' | 'reject') => {
    if (inFlight.current) return;
    resetErrors();
    setReason('');
    setDialog(next);
  };
  const reject = () => {
    if (inFlight.current) return;
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonInvalid(true);
      reasonRef.current?.focus();
      return;
    }
    run(() =>
      rejectAction.mutate(
        { id: campaign.id, version: campaign.version, reason: trimmed },
        callbacks,
      ),
    );
  };
  const failure = actions.find((action) => action.error)?.error;
  const rejectionError = reasonInvalid
    ? t('reasonRequired')
    : rejectAction.error
      ? errorText(rejectAction.error)
      : null;

  if (!showSubmit && !showSchedule && !showDecide) return null;

  return (
    <>
      <div className="flex flex-wrap gap-2">
        {campaign.startsAt !== null && showSubmit ? (
          <Button size="sm" aria-disabled={pending} onClick={() => transition(submitAction)}>
            {t('submit')}
          </Button>
        ) : null}
        {campaign.startsAt !== null && showSchedule ? (
          <Button size="sm" aria-disabled={pending} onClick={() => transition(scheduleAction)}>
            {t('schedule')}
          </Button>
        ) : null}
        {showDecide ? (
          <>
            <Button size="sm" aria-disabled={pending} onClick={() => openDialog('approve')}>
              {t('approve')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              aria-disabled={pending}
              onClick={() => openDialog('reject')}
            >
              {t('reject')}
            </Button>
          </>
        ) : null}
      </div>
      {campaign.startsAt === null && showSubmit ? (
        <p className="text-sm text-ink-muted">{t('needStart')}</p>
      ) : null}
      {dialog === null && failure ? (
        <Notice tone="danger" live>
          {errorText(failure)}
        </Notice>
      ) : null}
      <ConfirmDialog
        open={dialog === 'approve'}
        title={t('approveDialog.title')}
        body={t('approveDialog.body', { start: formatCampaignTime(campaign.startsAt) })}
        confirmLabel={t('approveDialog.confirm')}
        cancelLabel={t('approveDialog.keep')}
        pending={pending}
        error={approveAction.error ? errorText(approveAction.error) : null}
        onConfirm={() => transition(approveAction)}
        onClose={() => setDialog(null)}
      />
      <Dialog
        open={dialog === 'reject'}
        title={t('rejectDialog.title')}
        onOpenChange={(open) => !open && setDialog(null)}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" onClick={() => setDialog(null)}>
              {t('rejectDialog.keep')}
            </Button>
            <Button aria-disabled={pending} onClick={reject}>
              {t('rejectDialog.confirm')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <label htmlFor={reasonId} className="text-sm font-medium text-ink">
            {t('rejectDialog.reason')}
          </label>
          <textarea
            ref={reasonRef}
            id={reasonId}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setReasonInvalid(false);
            }}
            maxLength={500}
            readOnly={pending}
            aria-invalid={reasonInvalid}
            aria-describedby={`${countId}${rejectionError ? ` ${errorId}` : ''}`}
            className="min-h-28 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-2 aria-invalid:border-danger"
          />
          <p id={countId} className="text-xs text-ink-muted">
            {t('rejectDialog.count', { n: reason.length })}
          </p>
          {rejectionError ? <FormError id={errorId}>{rejectionError}</FormError> : null}
        </div>
      </Dialog>
    </>
  );
}
