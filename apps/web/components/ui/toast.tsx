'use client';
// Toasts: short messages that disappear by themselves. No dependency: a provider keeps the list,
// `useToast().toast()` adds one, and one region renders them.
// - Announced without taking focus: success is role="status" (polite), an error is role="alert"
//   (assertive). The region exists from the first render, so the announcement is not missed.
// - Time to read: 6 s, 10 s for an error; hovering or focusing a toast holds its timer (WCAG 2.2.1).
//   Each has a close button. A toast must never be the only place an error is shown for a form:
//   show field errors inline as well.
// - Never put tokens, passwords, OTP codes or full phone numbers in a toast.
import { useTranslations } from 'use-intl';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';
import { Button } from './button';

export type ToastKind = 'info' | 'error';

export interface ToastInput {
  title: string;
  description?: string;
  kind?: ToastKind;
}

interface ToastItem extends ToastInput {
  id: number;
  kind: ToastKind;
}

export const TOAST_MS = 6_000;
export const ERROR_TOAST_MS = 10_000;
/** Older toasts beyond this many are dropped, so a failing loop cannot fill the screen. */
export const MAX_TOASTS = 4;

interface ToastApi {
  toast: (input: ToastInput) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error('useToast must be used inside <ToastProvider>');
  return api;
}

export function ToastProvider({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('common');
  const [items, setItems] = useState<readonly ToastItem[]>([]);
  const nextId = useRef(0);

  const dismiss = useCallback((id: number) => {
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback((input: ToastInput) => {
    const item: ToastItem = { ...input, kind: input.kind ?? 'info', id: nextId.current++ };
    setItems((current) => [...current, item].slice(-MAX_TOASTS));
  }, []);

  const api = useMemo(() => ({ toast }), [toast]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <section
        aria-label={t('notifications')}
        className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--app-bottom-offset)+env(safe-area-inset-bottom))] z-50 flex flex-col items-center gap-2 p-4"
      >
        {items.map((item) => (
          <ToastView key={item.id} item={item} onDismiss={dismiss} closeLabel={t('dismiss')} />
        ))}
      </section>
    </ToastContext.Provider>
  );
}

function ToastView({
  item,
  onDismiss,
  closeLabel,
}: Readonly<{ item: ToastItem; onDismiss: (id: number) => void; closeLabel: string }>) {
  const [held, setHeld] = useState(false);
  const isError = item.kind === 'error';

  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => onDismiss(item.id), isError ? ERROR_TOAST_MS : TOAST_MS);
    return () => clearTimeout(timer);
  }, [held, isError, item.id, onDismiss]);

  return (
    <div
      role={isError ? 'alert' : 'status'}
      data-slot="toast"
      data-kind={item.kind}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      className={cn(
        'pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-card shadow-toast border p-4 text-ink',
        isError ? 'border-2 border-danger bg-danger-soft' : 'border-line bg-surface-raised',
      )}
    >
      {isError ? (
        <span aria-hidden="true" className="text-base font-semibold">
          !
        </span>
      ) : null}
      <div className="flex flex-1 flex-col gap-1">
        <p className="text-sm font-semibold">{item.title}</p>
        {item.description ? <p className="text-sm text-ink-muted">{item.description}</p> : null}
      </div>
      <Button
        variant="ghost"
        size="icon"
        aria-label={closeLabel}
        onClick={() => onDismiss(item.id)}
        className="-m-2"
      >
        <span aria-hidden="true">×</span>
      </Button>
    </div>
  );
}
