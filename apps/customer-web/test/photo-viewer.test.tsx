// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { PhotoGrid, type ViewerPhoto } from '../components/photo-viewer';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const future = '2099-01-01T00:00:00Z';
const photo = (over: Partial<ViewerPhoto> = {}): ViewerPhoto => ({
  id: 'p1',
  label: 'Ảnh trước buổi ngày 16/12/2026',
  url: 'https://files.example/p1?sig=abc',
  expiresAt: future,
  ...over,
});

it('opens a dialog with focus on Close, and Esc closes it and returns focus to the photo', async () => {
  const user = userEvent.setup();
  render(<PhotoGrid onExpired={vi.fn()} onReload={vi.fn()} photos={[photo()]} />);
  const thumb = screen.getByRole('button', { name: photo().label });
  await user.click(thumb);
  const dialog = screen.getByRole('dialog', { name: photo().label });
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Đóng' }));
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(thumb);
});

it('renders the photo without referrer, drag or any text beyond the date label', () => {
  const { container } = render(
    <PhotoGrid onExpired={vi.fn()} onReload={vi.fn()} photos={[photo()]} />,
  );
  const img = container.querySelector('img');
  expect(img?.getAttribute('src')).toBe(photo().url);
  expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(img?.getAttribute('alt')).toBe(photo().label);
  expect(img?.getAttribute('draggable')).toBe('false');
  expect(container.querySelector('a[download]')).toBeNull();
});

it('shows no <img> for an expired photo, asks once to refresh, and reloads on demand', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T00:00:00Z'));
  const onExpired = vi.fn();
  const onReload = vi.fn();
  const { container } = render(
    <PhotoGrid
      onExpired={onExpired}
      onReload={onReload}
      photos={[photo({ expiresAt: '2026-12-17T00:00:00Z' })]}
    />,
  );
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText('Ảnh đã hết hạn')).toBeTruthy();
  expect(onExpired).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Tải lại ảnh' }));
  expect(onReload).toHaveBeenCalledTimes(1);
});

it('treats an image load error as an expired link', () => {
  const onExpired = vi.fn();
  const { container } = render(
    <PhotoGrid onExpired={onExpired} onReload={vi.fn()} photos={[photo()]} />,
  );
  const img = container.querySelector('img');
  expect(img).not.toBeNull();
  fireEvent.error(img!);
  expect(onExpired).toHaveBeenCalledTimes(1);
});
