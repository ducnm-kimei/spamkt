// @vitest-environment jsdom
import { SERVICE_PACKAGE_IMAGE_MAX_BYTES } from '@spamkt/shared';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EntityImageField, type EntityImageLabels } from '../components/ui/entity-image-field';
import { polyfillDialog, renderScreen } from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(cleanup);

const labels: EntityImageLabels = {
  title: 'Ảnh minh họa',
  hint: 'PNG, JPEG hoặc WebP, tối đa 3 MB',
  upload: 'Tải ảnh lên',
  choose: 'Chọn ảnh',
  replace: 'Thay ảnh',
  remove: 'Gỡ ảnh',
  uploading: 'Đang tải ảnh…',
  removeTitle: 'Gỡ ảnh minh họa?',
  removeBody: 'Ảnh này sẽ không còn hiển thị.',
  saved: 'Đã lưu ảnh',
  removed: 'Đã gỡ ảnh',
  noPreview: 'Đã có ảnh nhưng chưa xem trước được.',
  type: 'Chọn ảnh PNG, JPEG hoặc WebP.',
  size: 'Ảnh rỗng hoặc vượt quá 3 MB.',
};

const png = () => new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });

function setup({
  imageUrl = null,
  hasImage = false,
  disabled = false,
  upload = vi.fn(async () => ({ id: 'next' })),
  remove = vi.fn(async () => ({ id: 'next' })),
  describeError = (error: unknown) => ({
    message: error instanceof Error ? error.message : 'Có lỗi.',
    conflict: false,
  }),
  onChanged = vi.fn(),
  onError = vi.fn(),
}: {
  imageUrl?: string | null;
  hasImage?: boolean;
  disabled?: boolean;
  upload?: (file: File) => Promise<{ id: string }>;
  remove?: () => Promise<{ id: string }>;
  describeError?: (error: unknown) => { message: string; conflict: boolean };
  onChanged?: (next: { id: string }) => void;
  onError?: (error: unknown) => void;
} = {}) {
  const view = renderScreen(
    <EntityImageField
      name="Mặt nạ phục hồi"
      imageUrl={imageUrl}
      hasImage={hasImage}
      disabled={disabled}
      labels={labels}
      upload={upload}
      remove={remove}
      describeError={describeError}
      onChanged={onChanged}
      onError={onError}
    />,
  );
  return { upload, remove, onChanged, onError, unmount: view.unmount };
}

const fileInput = () => screen.getByLabelText(labels.upload) as HTMLInputElement;
const pick = (file: File) => fireEvent.change(fileInput(), { target: { files: [file] } });

describe('EntityImageField', () => {
  it('shows only the choose action when there is no image', () => {
    setup();
    expect(screen.getByRole('button', { name: labels.choose })).toBeTruthy();
    expect(screen.queryByRole('button', { name: labels.replace })).toBeNull();
    expect(screen.queryByRole('button', { name: labels.remove })).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('shows replace and remove buttons and a named preview when an image exists', () => {
    setup({ imageUrl: 'https://cdn.test/a.png', hasImage: true });
    const img = screen.getByRole('img', { name: 'Mặt nạ phục hồi' });
    expect(img.getAttribute('src')).toBe('https://cdn.test/a.png');
    expect(screen.getByRole('button', { name: labels.replace })).toBeTruthy();
    expect(screen.getByRole('button', { name: labels.remove })).toBeTruthy();
    expect(screen.queryByRole('button', { name: labels.choose })).toBeNull();
  });

  it('shows the noPreview text without an img when hasImage has no preview URL', () => {
    setup({ imageUrl: null, hasImage: true });
    expect(screen.getByText(labels.noPreview)).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByRole('button', { name: labels.remove })).toBeTruthy();
  });

  it.each([
    [
      'wrong type',
      () => new File([new Uint8Array([1])], 'a.gif', { type: 'image/gif' }),
      labels.type,
    ],
    ['empty', () => new File([], 'a.png', { type: 'image/png' }), labels.size],
    [
      'too big',
      () =>
        new File([new Uint8Array(SERVICE_PACKAGE_IMAGE_MAX_BYTES + 1)], 'a.png', {
          type: 'image/png',
        }),
      labels.size,
    ],
  ])('rejects %s on the client and never calls upload', (_name, make, message) => {
    const { upload } = setup();
    pick(make());
    expect(screen.getByText(message)).toBeTruthy();
    expect(upload).not.toHaveBeenCalled();
    expect(fileInput().getAttribute('aria-describedby')).toBeTruthy();
  });

  it('uploads once, shows the saved toast and reports the returned entity', async () => {
    const next = { id: 'updated' };
    const upload = vi.fn(async () => next);
    const { onChanged } = setup({ upload });
    const file = png();
    pick(file);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(next));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(file);
    expect(await screen.findByText(labels.saved)).toBeTruthy();
  });

  it('reports a conflict rejection through onError and keeps the message inline', async () => {
    const error = new Error('Dữ liệu đã đổi.');
    const onChanged = vi.fn();
    const onError = vi.fn();
    const describeError = vi.fn(() => ({ message: 'Dữ liệu đã đổi.', conflict: true }));
    setup({
      upload: vi.fn(async () => {
        throw error;
      }),
      describeError,
      onChanged,
      onError,
    });
    pick(png());
    expect(await screen.findByText('Dữ liệu đã đổi.')).toBeTruthy();
    expect(describeError).toHaveBeenCalledWith(error);
    expect(onError).toHaveBeenCalledWith(error);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('keeps the buttons disabled while disabled or pending', async () => {
    const { unmount } = setup({ disabled: true, hasImage: true });
    expect(
      (screen.getByRole('button', { name: labels.replace }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: labels.remove }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(fileInput().disabled).toBe(true);
    unmount();

    let resolve: ((value: { id: string }) => void) | undefined;
    const upload = vi.fn(
      () =>
        new Promise<{ id: string }>((done) => {
          resolve = done;
        }),
    );
    setup({ upload, hasImage: true, imageUrl: 'https://cdn.test/a.png' });
    pick(png());
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    const pendingButton = screen.getByRole('button', {
      name: labels.uploading,
    }) as HTMLButtonElement;
    expect(pendingButton.disabled).toBe(true);
    expect(
      (screen.getByRole('button', { name: labels.remove }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => {
      resolve?.({ id: 'done' });
    });
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: labels.replace }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it('asks for confirmation before removing and calls remove once confirmed', async () => {
    const next = { id: 'removed' };
    const remove = vi.fn(async () => next);
    const { onChanged } = setup({
      imageUrl: 'https://cdn.test/a.png',
      hasImage: true,
      remove,
    });
    fireEvent.click(screen.getByRole('button', { name: labels.remove }));
    const dialog = await screen.findByRole('dialog', { name: labels.removeTitle });
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: labels.remove }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(next));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(labels.removed)).toBeTruthy();
  });

  it('shows a failed removal inside the open confirmation dialog', async () => {
    const describeError = vi.fn(() => ({ message: 'Không gỡ được ảnh.', conflict: false }));
    setup({
      imageUrl: 'https://cdn.test/a.png',
      hasImage: true,
      remove: vi.fn(async () => {
        throw new Error('failed');
      }),
      describeError,
    });
    fireEvent.click(screen.getByRole('button', { name: labels.remove }));
    const dialog = await screen.findByRole('dialog', { name: labels.removeTitle });
    fireEvent.click(within(dialog).getByRole('button', { name: labels.remove }));
    expect(await within(dialog).findByText('Không gỡ được ảnh.')).toBeTruthy();
    expect(dialog.hasAttribute('open')).toBe(true);
  });

  it('gives the hidden file input an accessible name and a hint via aria-describedby', () => {
    setup();
    const input = fileInput();
    expect(input.type).toBe('file');
    expect(input.getAttribute('accept')).toContain('image/png');
    const hintId = input.getAttribute('aria-describedby');
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId!)?.textContent).toBe(labels.hint);
  });
});
