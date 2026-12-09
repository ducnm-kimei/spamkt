// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ContactSheet } from '../components/contact-sheet';
import type { PublicBranch } from '../lib/portal/public';

// jsdom has no showModal/close; copied from apps/web/test/helpers/api-harness.tsx.
function polyfillDialog() {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
}

beforeAll(polyfillDialog);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const branch = (n: number, overrides: Partial<PublicBranch> = {}): PublicBranch => ({
  id: uid(n),
  name: `Cơ sở ${n}`,
  address: null,
  publicPhoneE164: `+8428123456${String(n).padStart(2, '0')}`,
  zaloUrl: `https://zalo.me/8428123456${String(n).padStart(2, '0')}`,
  ...overrides,
});

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const spy = vi.fn(writeText);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: spy }, configurable: true });
  return spy;
}

it('one branch: no radio, links use the published tel: and Zalo URL as is', () => {
  render(<ContactSheet branches={[branch(1)]} onClose={() => undefined} open />);
  const dialog = screen.getByRole('dialog', { name: 'Liên hệ spa' });
  expect(dialog.hasAttribute('open')).toBe(true);
  expect(screen.queryAllByRole('radio')).toHaveLength(0);
  expect(screen.getByRole('link', { name: 'Gọi' }).getAttribute('href')).toBe('tel:+842812345601');
  const zalo = screen.getByRole('link', { name: 'Mở Zalo (mở tab mới)' });
  expect(zalo.getAttribute('href')).toBe('https://zalo.me/842812345601');
  expect(zalo.getAttribute('target')).toBe('_blank');
  expect(zalo.getAttribute('rel')).toBe('noopener noreferrer');
  expect(screen.getByText('Nếu không mở được ứng dụng, hãy sao chép liên hệ.')).toBeTruthy();
});

it('three branches: three radios, the first chosen, changing it changes the links', async () => {
  const user = userEvent.setup();
  render(
    <ContactSheet branches={[branch(1), branch(2), branch(3)]} onClose={() => undefined} open />,
  );
  expect(screen.getByRole('group', { name: 'Bạn muốn liên hệ cơ sở nào?' })).toBeTruthy();
  const radios = screen.getAllByRole('radio');
  expect(radios).toHaveLength(3);
  expect((radios[0] as HTMLInputElement).checked).toBe(true);
  await user.click(screen.getByRole('radio', { name: 'Cơ sở 3' }));
  expect(screen.getByRole('link', { name: 'Gọi' }).getAttribute('href')).toBe('tel:+842812345603');
  expect(screen.getByRole('link', { name: /^Mở Zalo/ }).getAttribute('href')).toBe(
    'https://zalo.me/842812345603',
  );
});

it('a branch without contact says so and offers no action', () => {
  render(
    <ContactSheet
      branches={[branch(1, { publicPhoneE164: null, zaloUrl: null })]}
      onClose={() => undefined}
      open
    />,
  );
  expect(screen.getByText('Spa chưa công bố liên hệ')).toBeTruthy();
  expect(screen.queryAllByRole('link')).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'Sao chép liên hệ' })).toBeNull();
});

it('hides the call link when only Zalo is published', () => {
  render(
    <ContactSheet
      branches={[branch(1, { publicPhoneE164: null })]}
      onClose={() => undefined}
      open
    />,
  );
  expect(screen.queryByRole('link', { name: 'Gọi' })).toBeNull();
  expect(screen.getByRole('link', { name: /^Mở Zalo/ })).toBeTruthy();
});

it('copies "<name>: <national phone> <zaloUrl>" and says copied', async () => {
  const writeText = stubClipboard(async () => undefined);
  render(<ContactSheet branches={[branch(1)]} onClose={() => undefined} open />);
  fireEvent.click(screen.getByRole('button', { name: 'Sao chép liên hệ' }));
  expect(await screen.findByText('Đã sao chép')).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith('Cơ sở 1: 02812345601 https://zalo.me/842812345601');
});

it('shows the contact to write down when the clipboard throws, never "copied"', async () => {
  stubClipboard(async () => {
    throw new Error('denied');
  });
  render(<ContactSheet branches={[branch(1)]} onClose={() => undefined} open />);
  fireEvent.click(screen.getByRole('button', { name: 'Sao chép liên hệ' }));
  expect(
    await screen.findByText(
      'Không sao chép được. Hãy ghi lại: Cơ sở 1: 02812345601 https://zalo.me/842812345601',
    ),
  ).toBeTruthy();
  expect(screen.queryByText('Đã sao chép')).toBeNull();
});

it('closes from the labelled button, calls onClose and returns focus to the opener', async () => {
  const onClose = vi.fn();
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  const { rerender } = render(
    <ContactSheet branches={[branch(1)]} onClose={onClose} open={false} />,
  );
  rerender(<ContactSheet branches={[branch(1)]} onClose={onClose} open />);
  fireEvent.click(screen.getByRole('button', { name: 'Đóng' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

it('several branches: the first one with a contact is chosen by default', () => {
  render(
    <ContactSheet
      branches={[
        branch(1, { publicPhoneE164: null, zaloUrl: null }),
        branch(2, { publicPhoneE164: null }),
        branch(3),
      ]}
      onClose={() => undefined}
      open
    />,
  );
  expect((screen.getByRole('radio', { name: 'Cơ sở 1' }) as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole('radio', { name: 'Cơ sở 2' }) as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByRole('link', { name: 'Gọi' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Mở Zalo (mở tab mới)' }).getAttribute('href')).toBe(
    'https://zalo.me/842812345602',
  );
});
