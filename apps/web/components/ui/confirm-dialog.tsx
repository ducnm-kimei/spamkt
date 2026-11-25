'use client';
// Confirmation for destructive or hard-to-undo actions (lock an account, sign a device out, delete
// a role). The safe choice is first and the default focus; a failed action keeps the dialog open
// and shows the error, so nothing looks done when it is not.
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from './button';
import { Dialog } from './dialog';

export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel,
  pending = false,
  error = null,
  onConfirm,
  onClose,
}: Readonly<{
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  /** Defaults to the common "cancel" label. */
  cancelLabel?: string;
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
}>) {
  const t = useTranslations('common');
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={title}
      description={body}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {cancelLabel ?? t('cancel')}
          </Button>
          <Button aria-disabled={pending} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {error ? <FormError id="confirm-error">{error}</FormError> : null}
    </Dialog>
  );
}
