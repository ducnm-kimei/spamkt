// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppStatus } from '../components/app-status';
import { waitingStore } from '../lib/pwa-registration';

const OFFLINE = 'Bạn đang ngoại tuyến. Lịch hẹn, liệu trình và đặt lịch cần có mạng.';
afterEach(() => {
  cleanup();
  act(() => waitingStore.set(null));
  vi.restoreAllMocks();
});

function setOnline(value: boolean) {
  vi.spyOn(Navigator.prototype, 'onLine', 'get').mockReturnValue(value);
  act(() => {
    window.dispatchEvent(new Event(value ? 'online' : 'offline'));
  });
}

it('shows nothing while online with no waiting update', () => {
  const { container } = render(<AppStatus />);
  expect(container.textContent).toBe('');
  expect(screen.queryByRole('status')).toBeNull();
});
it('announces offline in a live region and hides it when back online', () => {
  render(<AppStatus />);
  setOnline(false);
  const banner = screen.getByRole('status');
  expect(banner.textContent).toContain(OFFLINE);
  expect(banner.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  setOnline(true);
  expect(screen.queryByText(OFFLINE)).toBeNull();
});
it('offers an update for a waiting worker and disables the button once pressed', () => {
  const postMessage = vi.fn();
  render(<AppStatus />);
  act(() => waitingStore.set({ postMessage } as never as ServiceWorker));
  expect(screen.getByText('Đã có phiên bản mới của app.')).toBeTruthy();
  const button = screen.getByRole('button', { name: 'Cập nhật' });
  fireEvent.click(button);
  expect(postMessage.mock.calls).toEqual([[{ type: 'SKIP_WAITING' }]]);
  const pressed = screen.getByRole('button', { name: 'Đang cập nhật…' });
  expect(pressed.hasAttribute('disabled')).toBe(true);
  fireEvent.click(pressed);
  expect(postMessage).toHaveBeenCalledOnce();
});
it('re-enables the button for a newer waiting worker and clears the banner when none waits', () => {
  const first = { postMessage: vi.fn() };
  const second = { postMessage: vi.fn() };
  render(<AppStatus />);
  act(() => waitingStore.set(first as never as ServiceWorker));
  fireEvent.click(screen.getByRole('button', { name: 'Cập nhật' }));
  expect(screen.getByRole('button', { name: 'Đang cập nhật…' })).toBeTruthy();
  act(() => waitingStore.set(second as never as ServiceWorker));
  const button = screen.getByRole('button', { name: 'Cập nhật' });
  expect(button.hasAttribute('disabled')).toBe(false);
  fireEvent.click(button);
  expect(second.postMessage.mock.calls).toEqual([[{ type: 'SKIP_WAITING' }]]);
  act(() => waitingStore.set(null));
  expect(screen.queryByRole('button')).toBeNull();
});
it('never writes to browser storage', () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  render(<AppStatus />);
  setOnline(false);
  act(() => waitingStore.set({ postMessage: vi.fn() } as never as ServiceWorker));
  fireEvent.click(screen.getByRole('button', { name: 'Cập nhật' }));
  expect(setItem).not.toHaveBeenCalled();
});
