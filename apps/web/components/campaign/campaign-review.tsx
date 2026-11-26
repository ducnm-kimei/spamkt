'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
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
  canEdit,
  canSchedule,
  canSubmit,
  formatCampaignTime,
  type Campaign,
} from '@/lib/campaign/model';
import { useCampaignAction, useRejectCampaign } from '@/lib/campaign/queries';
import { useCampaignSettings } from '@/lib/campaign/settings';

type Props = Readonly<{ campaign: Campaign; me: Me }>;
type ReviewDialog = Pick<Campaign, 'id' | 'version' | 'status' | 'startsAt'> & {
  kind: 'approve' | 'reject';
};

export function CampaignReview({ campaign, me }: Props) {
  const reviewable =
    campaign.status === 'draft' ||
    campaign.status === 'rejected' ||
    campaign.status === 'pending_approval';
  const t = useTranslations('campaign.review');
  const errorText = useCampaignErrorText();
  // Keep request results mounted through every status without fetching irrelevant settings.
  const settings = useCampaignSettings(reviewable && can(me, 'tenant.settings'));
  const s = settings.data ?? null;
  const submitAction = useCampaignAction('submit');
  const scheduleAction = useCampaignAction('schedule');
  const approveAction = useCampaignAction('approve');
  const rejectAction = useRejectCampaign();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [dialog, setDialog] = useState<ReviewDialog | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [changed, setChanged] = useState(false);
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
  const showEdit = canEdit(campaign, me);
  const showButtons =
    showEdit || showDecide || (campaign.startsAt !== null && (showSubmit || showSchedule));
  const needStart = campaign.startsAt === null && showSubmit;

  useEffect(() => {
    if (
      dialog === null ||
      pending ||
      inFlight.current ||
      (dialog.id === campaign.id &&
        dialog.version === campaign.version &&
        dialog.status === campaign.status)
    )
      return;
    setDialog(null);
    setReason('');
    setReasonInvalid(false);
    setChanged(failure === null);
  }, [campaign.id, campaign.version, campaign.status, dialog, pending, failure]);

  const resetErrors = () => {
    setFailure(null);
    setReasonInvalid(false);
  };
  const closeDialog = () => {
    setDialog(null);
    setReason('');
    setReasonInvalid(false);
  };
  const run = async (request: () => Promise<unknown>) => {
    // Mutation state updates on the next render; lock immediately against repeated clicks.
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    resetErrors();
    setChanged(false);
    try {
      // mutateAsync also awaits onSettled's refetch. Keep the dialog pinned until the outcome
      // is known, so a successful decision's own refetch cannot produce a change notice.
      await request();
      closeDialog();
    } catch (error) {
      setFailure(error);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  const transition = (
    action: typeof submitAction,
    reviewed: Pick<Campaign, 'id' | 'version'> = campaign,
  ) => run(() => action.mutateAsync({ id: reviewed.id, version: reviewed.version }));
  const openDialog = (next: 'approve' | 'reject') => {
    if (inFlight.current) return;
    resetErrors();
    setChanged(false);
    setReason('');
    const { id, version, status, startsAt } = campaign;
    setDialog({ kind: next, id, version, status, startsAt });
  };
  const reject = () => {
    if (inFlight.current || dialog?.kind !== 'reject') return;
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonInvalid(true);
      reasonRef.current?.focus();
      return;
    }
    const { id, version } = dialog;
    void run(() => rejectAction.mutateAsync({ id, version, reason: trimmed }));
  };
  const rejectionError = reasonInvalid
    ? t('reasonRequired')
    : dialog?.kind === 'reject' && failure !== null
      ? errorText(failure)
      : null;

  if (!showButtons && !needStart && dialog === null && failure === null && !changed) return null;

  return (
    <>
      {showButtons ? (
        <div className="flex flex-wrap gap-2">
          {showEdit ? (
            <Button asChild variant="outline" size="sm">
              <Link href={`/campaign/moi?sua=${campaign.id}`}>{t('edit')}</Link>
            </Button>
          ) : null}
          {campaign.startsAt !== null && showSubmit ? (
            <Button size="sm" aria-disabled={pending} onClick={() => void transition(submitAction)}>
              {t('submit')}
            </Button>
          ) : null}
          {campaign.startsAt !== null && showSchedule ? (
            <Button
              size="sm"
              aria-disabled={pending}
              onClick={() => void transition(scheduleAction)}
            >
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
      ) : null}
      {showEdit && (campaign.status === 'paused' || campaign.status === 'auto_paused') ? (
        <p className="text-sm text-ink-muted">{t('editPausedNote')}</p>
      ) : null}
      {needStart ? <p className="text-sm text-ink-muted">{t('needStart')}</p> : null}
      {dialog === null && failure !== null ? (
        <Notice tone="danger" live>
          {errorText(failure)}
        </Notice>
      ) : null}
      {dialog === null && failure === null && changed ? (
        <Notice tone="warning" live>
          {t('changed')}
        </Notice>
      ) : null}
      <ConfirmDialog
        open={dialog?.kind === 'approve'}
        title={t('approveDialog.title')}
        body={t('approveDialog.body', {
          start: formatCampaignTime(dialog ? dialog.startsAt : campaign.startsAt),
        })}
        confirmLabel={t('approveDialog.confirm')}
        cancelLabel={t('approveDialog.keep')}
        pending={pending}
        error={dialog?.kind === 'approve' && failure !== null ? errorText(failure) : null}
        onConfirm={() => {
          if (dialog?.kind === 'approve') void transition(approveAction, dialog);
        }}
        onClose={closeDialog}
      />
      <Dialog
        open={dialog?.kind === 'reject'}
        title={t('rejectDialog.title')}
        onOpenChange={(open) => !open && closeDialog()}
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" onClick={closeDialog}>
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
