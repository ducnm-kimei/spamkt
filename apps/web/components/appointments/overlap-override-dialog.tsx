'use client';

import { OVERLAP_OVERRIDE_REASON_CODES, type OverlapOverrideReasonCode } from '@spamkt/shared';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';

const control =
  'min-h-11 w-full rounded-control border border-line bg-surface-raised px-3 py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';

export function OverlapOverrideDialog({
  time,
  pending,
  onConfirm,
  onClose,
}: Readonly<{
  time: string;
  pending: boolean;
  onConfirm: (code: OverlapOverrideReasonCode) => void;
  onClose: () => void;
}>) {
  const t = useTranslations('appointments.form.overlap');
  const common = useTranslations('common');
  const [code, setCode] = useState<OverlapOverrideReasonCode | ''>('');
  return (
    <Dialog
      open
      title={t('dialogTitle')}
      description={t('body', { time })}
      onOpenChange={(open) => !open && onClose()}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {common('cancel')}
          </Button>
          <Button disabled={!code || pending} onClick={() => code && onConfirm(code)}>
            {t('confirm')}
          </Button>
        </>
      }
    >
      <label className="grid min-w-0 gap-1">
        <span className="text-sm font-medium">{t('reasonLabel')}</span>
        <select
          className={control}
          value={code}
          onChange={(event) => setCode(event.target.value as OverlapOverrideReasonCode | '')}
        >
          <option value="">{t('reasonPlaceholder')}</option>
          {OVERLAP_OVERRIDE_REASON_CODES.map((reason) => (
            <option key={reason} value={reason}>
              {t(`reasons.${reason}`)}
            </option>
          ))}
        </select>
      </label>
    </Dialog>
  );
}
