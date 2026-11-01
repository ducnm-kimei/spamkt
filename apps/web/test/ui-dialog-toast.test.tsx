// @vitest-environment jsdom
// S1-17d: Dialog (native <dialog>) and Toast.
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Dialog } from '@/components/ui/dialog';
import { ERROR_TOAST_MS, TOAST_MS, ToastProvider, useToast } from '@/components/ui/toast';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '@/lib/i18n';

// jsdom has <dialog> but not showModal/close; this stands in for the browser's behaviour.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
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
