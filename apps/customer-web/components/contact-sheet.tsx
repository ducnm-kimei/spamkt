'use client';
// "Liên hệ spa": the published phone and Zalo link of one branch, chosen when there are several.
// Only the tel:/Zalo URL the API published is used, never with an added parameter, and nothing
// about the visitor goes out. Opening another app is not observable, so the sheet never claims a
// message was sent; copying is the fallback.
import { useEffect, useId, useRef, useState } from 'react';
import { t } from '../lib/i18n';
import { nationalPhone, type PublicBranch } from '../lib/portal/public';

type CopyState = { kind: 'idle' } | { kind: 'copied' } | { kind: 'failed'; text: string };

/** '<name>: <0…> <zaloUrl>' with only the published parts. */
function contactText(branch: PublicBranch): string {
  const parts = [
    branch.publicPhoneE164 === null ? null : nationalPhone(branch.publicPhoneE164),
    branch.zaloUrl,
  ].filter((part): part is string => part !== null);
  return `${branch.name}: ${parts.join(' ')}`;
}

export function ContactSheet({
  branches,
  open,
  onClose,
}: Readonly<{ branches: readonly PublicBranch[]; open: boolean; onClose: () => void }>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const titleId = useId();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copy, setCopy] = useState<CopyState>({ kind: 'idle' });

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      openerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const handleClose = () => {
      openerRef.current?.focus();
      openerRef.current = null;
      setCopy({ kind: 'idle' });
      onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);

  const selected =
    branches.find((branch) => branch.id === selectedId) ??
    branches.find((branch) => branch.publicPhoneE164 !== null || branch.zaloUrl !== null) ??
    branches[0] ??
    null;
  const hasContact =
    selected !== null && (selected.publicPhoneE164 !== null || selected.zaloUrl !== null);

  const copyContact = async () => {
    if (selected === null) return;
    const text = contactText(selected);
    try {
      await navigator.clipboard.writeText(text);
      setCopy({ kind: 'copied' });
    } catch {
      setCopy({ kind: 'failed', text });
    }
  };

  return (
    <dialog aria-labelledby={titleId} className="khach-sheet" ref={dialogRef}>
      <div className="khach-sheet-head">
        <h2 id={titleId}>{t('contact.title')}</h2>
        <button
          aria-label={t('contact.close')}
          className="khach-sheet-close"
          onClick={() => dialogRef.current?.close()}
          type="button"
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      {branches.length > 1 && (
        <fieldset className="khach-radio">
          <legend>{t('contact.choose')}</legend>
          {branches.map((branch) => (
            <label key={branch.id}>
              <input
                checked={selected?.id === branch.id}
                name={`${titleId}-branch`}
                onChange={() => {
                  setSelectedId(branch.id);
                  setCopy({ kind: 'idle' });
                }}
                type="radio"
                value={branch.id}
              />
              {branch.name}
            </label>
          ))}
        </fieldset>
      )}
      {selected !== null && hasContact ? (
        <>
          <div className="khach-actions">
            {selected.publicPhoneE164 !== null && (
              <a className="khach-action" href={`tel:${selected.publicPhoneE164}`}>
                {t('contact.call')}
              </a>
            )}
            {selected.zaloUrl !== null && (
              <a
                aria-label={`${t('contact.zalo')} ${t('home.newTab')}`}
                className="khach-action"
                href={selected.zaloUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                {t('contact.zalo')}
              </a>
            )}
            <button className="khach-action" onClick={() => void copyContact()} type="button">
              {t('contact.copy')}
            </button>
          </div>
          <p aria-live="polite" className="khach-sheet-status">
            {copy.kind === 'copied' && t('contact.copied')}
            {copy.kind === 'failed' && t('contact.copyFailed', { text: copy.text })}
          </p>
          <p className="khach-sheet-hint">{t('contact.hint')}</p>
        </>
      ) : (
        <p>{t('contact.none')}</p>
      )}
    </dialog>
  );
}
