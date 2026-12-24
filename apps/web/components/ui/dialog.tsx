'use client';
// Dialog on the native <dialog> element (showModal): the browser traps focus inside, makes the rest
// of the page inert, closes on Escape and returns focus to the control that opened it, so none of
// that is reimplemented here. What this adds:
// - controlled `open` / `onOpenChange`; every way of closing (Escape, the close button, a click on
//   the backdrop, `open` turning false) ends in the same state;
// - an accessible name (`title`, linked with aria-labelledby) and optional `description`;
// - hand-ported theme tokens (see lib/utils.ts). Visible text comes from the Vietnamese catalog.
// Destructive confirmations: put the safe action first in `footer` and do not close on backdrop
// click (`dismissOnBackdrop={false}`).
import { useTranslations } from 'use-intl';
import {
  useEffect,
  useId,
  useRef,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { cn } from '@/lib/utils';
import { Button } from './button';

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  /** Close on a click outside the panel (default true). */
  dismissOnBackdrop?: boolean;
  /** False while the dialog must stay up (e.g. a request in flight): Escape is refused, and a
   * close the browser forces anyway is undone. The parent still ignores `onOpenChange(false)`. */
  dismissible?: boolean;
  className?: string;
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  dismissOnBackdrop = true,
  dismissible = true,
  className,
}: Readonly<DialogProps>) {
  const t = useTranslations('common');
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // The element closes itself on Escape: report it. A close we caused (open=false) reports the
  // same value the parent already holds. The native close event does not bubble, but React
  // propagates it through the component tree: stop it here so closing a dialog nested inside
  // another (e.g. the materials dialog inside the appointment sheet) never closes the outer one.
  const handleClose = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.stopPropagation();
    // Browsers may close on a repeated Escape or a back gesture even after `cancel` was refused.
    if (!dismissible && open) {
      ref.current?.showModal();
      return;
    }
    onOpenChange(false);
  };
  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.stopPropagation();
    if (!dismissible) event.preventDefault();
  };
  const handleBackdrop = (event: MouseEvent<HTMLDialogElement>) => {
    // The panel's padding is inside the element too; only a click on the ::backdrop targets the
    // dialog itself (the content is wrapped in a div that fills it).
    if (dismissOnBackdrop && event.target === event.currentTarget) onOpenChange(false);
  };

  return (
    <dialog
      ref={ref}
      data-slot="dialog"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onClose={handleClose}
      onCancel={handleCancel}
      onClick={handleBackdrop}
      className={cn(
        'm-auto w-[calc(100%-2rem)] max-w-md rounded-dialog shadow-dialog border border-line bg-surface-raised p-0 text-ink',
        'backdrop:bg-overlay',
        'phone:mt-auto phone:mb-0 phone:w-full phone:max-w-none phone:max-h-[90dvh] phone:overflow-y-auto phone:rounded-b-none phone:animate-sheet-up motion-reduce:animate-none',
        className,
      )}
    >
      <div className="flex flex-col gap-4 p-5">
        <span
          data-slot="dialog-handle"
          aria-hidden="true"
          className="hidden phone:mx-auto phone:block phone:h-1 phone:w-9 phone:shrink-0 phone:rounded-full phone:bg-line"
        />
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h2 id={titleId} className="text-lg leading-tight font-semibold text-balance">
              {title}
            </h2>
            {description ? (
              <p id={descriptionId} className="text-sm text-ink-muted">
                {description}
              </p>
            ) : null}
          </div>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('close')}
            onClick={() => onOpenChange(false)}
            className="-mt-2 -mr-2"
          >
            <span aria-hidden="true">×</span>
          </Button>
        </div>
        {children}
        {footer ? (
          <footer className="flex flex-wrap justify-end gap-2 phone:sticky phone:-bottom-5 phone:-mx-5 phone:-mb-5 phone:bg-surface-raised phone:px-5 phone:pt-4 phone:pb-[calc(1.25rem+env(safe-area-inset-bottom))]">
            {footer}
          </footer>
        ) : null}
      </div>
    </dialog>
  );
}
