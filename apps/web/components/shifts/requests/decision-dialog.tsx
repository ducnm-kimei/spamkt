'use client';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import {
  DECISION_REASON_MAX,
  decisionErrorKey,
  rejectReason,
  useDecide,
  useRequestDetail,
  type RequestKind,
} from '@/lib/shift/requests';
import { AffectedList } from './affected-list';

export function DecisionDialog({
  branchId,
  kind,
  id,
  mode,
  onClose,
  onDone,
}: Readonly<{
  branchId: string;
  kind: RequestKind;
  id: string;
  mode: 'approve' | 'reject';
  onClose: () => void;
  onDone: () => void;
}>) {
  const t = useTranslations('shiftRequests.decide');
  const detail = useRequestDetail(branchId, kind, id);
  const { mutation } = useDecide(branchId);
  const [raw, setRaw] = useState('');
  const fieldId = useId();
  const reason = rejectReason(raw);
  const affected = detail.data?.affectedAppointmentIds ?? [];
  const ready = detail.data !== undefined;
  const errorKey = mutation.isError ? decisionErrorKey(mutation.error) : null;
  const canSubmit = ready && !mutation.isPending && (mode === 'approve' || reason !== null);
  const submit = () => {
    if (!detail.data || !canSubmit) return;
    const version = detail.data.request.version;
    const vars =
      mode === 'approve'
        ? ({ kind, id, action: 'approve', version } as const)
        : ({ kind, id, action: 'reject', version, reason: reason ?? '' } as const);
    mutation.mutate(vars, {
      onSuccess: onDone,
      onError: (error) => {
        const key = decisionErrorKey(error);
        if (key === 'conflict' || key === 'stale' || key === 'gone' || key === 'forbidden')
          onDone();
      },
    });
  };
  const footer = (
    <>
      <Button variant="outline" onClick={onClose}>
        {mode === 'approve' ? t('back') : t('cancel')}
      </Button>
      <Button aria-disabled={!canSubmit} onClick={submit}>
        {mode === 'approve'
          ? affected.length > 0
            ? t('approveAnyway')
            : t('approve')
          : t('reject')}
      </Button>
    </>
  );
  return (
    <Dialog
      open
      onOpenChange={(next) => !next && !mutation.isPending && onClose()}
      title={mode === 'approve' ? t('approveTitle') : t('rejectTitle')}
      description={
        mode === 'approve' && affected.length > 0
          ? t('affectedWarning', { n: detail.data?.affectedCount ?? affected.length })
          : mode === 'approve'
            ? t('approveBody')
            : t('rejectNote')
      }
      dismissOnBackdrop={false}
      footer={footer}
    >
      <div className="flex min-w-0 flex-col gap-3">
        {mode === 'reject' ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={fieldId} className="text-sm font-medium">
              {t('reasonLabel')}
            </label>
            <textarea
              id={fieldId}
              value={raw}
              onChange={(event) => setRaw(event.target.value)}
              rows={3}
              aria-invalid={raw.length > 0 && reason === null}
              className="w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
            />
            {reason === null ? (
              <p className="text-sm text-ink-muted">
                {t('reasonRule', { max: DECISION_REASON_MAX })}
              </p>
            ) : null}
          </div>
        ) : null}
        {detail.isError ? <FormError id="decide-load">{t('loadError')}</FormError> : null}
        {mode === 'approve' ? (
          <AffectedList ids={affected} count={detail.data?.affectedCount} />
        ) : null}
        {errorKey ? <FormError id="decide-error">{t(`errors.${errorKey}`)}</FormError> : null}
      </div>
    </Dialog>
  );
}
