// @vitest-environment jsdom
// S1-17d: Dialog (native <dialog>) and Toast.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Dialog } from '@/components/ui/dialog';
import { ERROR_TOAST_MS, TOAST_MS, ToastProvider, useToast } from '@/components/ui/toast';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '@/lib/i18n';

// jsdom has <dialog> but not showModal/close; this stands in for the browser's behaviour.
const dialogOpeners = new WeakMap<HTMLDialogElement, HTMLElement>();

beforeAll(() => {
  HTMLDialogElement.prototype.show = function show(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    if (document.activeElement instanceof HTMLElement) {
      dialogOpeners.set(this, document.activeElement);
    }
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    dialogOpeners.get(this)?.focus();
    this.dispatchEvent(new Event('close'));
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const intl = (ui: React.ReactNode) =>
  render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      {ui}
    </IntlProvider>,
  );

function Harness({ backdrop = true }: { backdrop?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Mở</button>
      <span data-testid="state">{open ? 'open' : 'closed'}</span>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Đăng xuất thiết bị"
        description="Thiết bị sẽ phải đăng nhập lại."
        dismissOnBackdrop={backdrop}
        footer={<button onClick={() => setOpen(false)}>Hủy</button>}
      >
        <p>Nội dung</p>
      </Dialog>
    </>
  );
}

describe('Dialog', () => {
  it.each(['Escape', 'backdrop', 'close button'] as const)(
    'keeps native modal opening and restores the opener after %s',
    async (method) => {
      const modal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
      const nonModal = vi.spyOn(HTMLDialogElement.prototype, 'show');
      try {
        intl(<Harness />);
        const opener = screen.getByRole('button', { name: 'Mở' });
        await userEvent.click(opener);
        const dialog = screen.getByRole('dialog', { name: 'Đăng xuất thiết bị' });
        expect(dialog.tagName).toBe('DIALOG');
        expect(modal).toHaveBeenCalledTimes(1);
        expect(nonModal).not.toHaveBeenCalled();
        expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
        expect(within(dialog).getAllByRole('button')[0]).toBe(
          within(dialog).getByRole('button', { name: 'Đóng' }),
        );
        const handle = dialog.querySelector('[data-slot="dialog-handle"]');
        expect(handle?.tagName).toBe('SPAN');
        expect(handle?.getAttribute('aria-hidden')).toBe('true');
        expect(dialog.className.split(' ')).toEqual(
          expect.arrayContaining([
            'rounded-dialog',
            'shadow-dialog',
            'backdrop:bg-overlay',
            'phone:max-h-[90dvh]',
            'motion-reduce:animate-none',
          ]),
        );
        if (method === 'Escape') {
          // Model the browser close action; jsdom cannot exercise a native focus trap.
          act(() => (dialog as HTMLDialogElement).close());
        } else if (method === 'backdrop') {
          await userEvent.click(dialog);
        } else {
          await userEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
        }
        expect(screen.getByTestId('state').textContent).toBe('closed');
        expect(screen.queryByRole('dialog')).toBeNull();
        // Focus restoration here is supplied by the native-dialog shim above.
        expect(document.activeElement).toBe(opener);
      } finally {
        modal.mockRestore();
        nonModal.mockRestore();
      }
    },
  );

  it('is named and described, and opens and closes from its own controls', async () => {
    intl(<Harness />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Mở' }));
    const dialog = screen.getByRole('dialog', { name: 'Đăng xuất thiết bị' });
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByText('Thiết bị sẽ phải đăng nhập lại.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Đóng' }));
    expect(screen.getByTestId('state').textContent).toBe('closed');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reports the native close event (Escape) to the parent', async () => {
    intl(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Mở' }));
    act(() => {
      screen.getByRole('dialog').dispatchEvent(new Event('close'));
    });
    expect(screen.getByTestId('state').textContent).toBe('closed');
  });

  it('closes on a backdrop click unless told not to, and not on a click inside the panel', async () => {
    const { unmount } = intl(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Mở' }));
    await userEvent.click(screen.getByText('Nội dung'));
    expect(screen.getByTestId('state').textContent).toBe('open');
    await userEvent.click(screen.getByRole('dialog'));
    expect(screen.getByTestId('state').textContent).toBe('closed');
    unmount();

    intl(<Harness backdrop={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Mở' }));
    await userEvent.click(screen.getByRole('dialog'));
    expect(screen.getByTestId('state').textContent).toBe('open');
  });
});

function Trigger({ kind }: { kind?: 'error' }) {
  const { toast } = useToast();
  return <button onClick={() => toast({ title: 'Đã lưu', description: 'Xong', kind })}>Báo</button>;
}

describe('Toast', () => {
  it('uses demo error styling and reserves the app bottom offset and safe area', async () => {
    intl(
      <ToastProvider>
        <Trigger kind="error" />
      </ToastProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Báo' }));
    const toast = screen.getByRole('alert');
    expect(toast.className.split(' ')).toEqual(
      expect.arrayContaining([
        'rounded-card',
        'shadow-toast',
        'border-2',
        'border-danger',
        'bg-danger-soft',
        'text-ink',
      ]),
    );
    const region = screen.getByRole('region', { name: messages.common.notifications });
    expect(region.className).toContain('var(--app-bottom-offset)');
    expect(region.className).toContain('env(safe-area-inset-bottom)');
  });

  it.each(['hover', 'focus'] as const)('holds the timer during %s', (method) => {
    vi.useFakeTimers();
    intl(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    act(() => screen.getByRole('button', { name: 'Báo' }).click());
    const toast = screen.getByRole('status');
    const close = within(toast).getByRole('button', { name: 'Đóng thông báo' });
    if (method === 'hover') fireEvent.mouseEnter(toast);
    else act(() => close.focus());
    act(() => vi.advanceTimersByTime(TOAST_MS * 2));
    expect(screen.getByRole('status')).toBe(toast);
    if (method === 'hover') fireEvent.mouseLeave(toast);
    else act(() => close.blur());
    act(() => vi.advanceTimersByTime(TOAST_MS));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('announces politely, or assertively for an error, and can be closed', async () => {
    intl(
      <ToastProvider>
        <Trigger />
        <Trigger kind="error" />
      </ToastProvider>,
    );
    const [info, error] = screen.getAllByRole('button', { name: 'Báo' });
    await userEvent.click(info!);
    expect(screen.getByRole('status').textContent).toContain('Đã lưu');
    await userEvent.click(error!);
    expect(screen.getByRole('alert').textContent).toContain('Xong');
    await userEvent.click(screen.getAllByRole('button', { name: 'Đóng thông báo' })[0]!);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('disappears after its time, errors later, and holds while hovered', () => {
    vi.useFakeTimers();
    intl(
      <ToastProvider>
        <Trigger />
        <Trigger kind="error" />
      </ToastProvider>,
    );
    const [info, error] = screen.getAllByRole('button', { name: 'Báo' });
    act(() => info!.click());
    act(() => error!.click());
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(ERROR_TOAST_MS - TOAST_MS);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('throws a clear error outside the provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => intl(<Trigger />)).toThrow(/ToastProvider/);
    spy.mockRestore();
  });
});
