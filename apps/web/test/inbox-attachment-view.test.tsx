// @vitest-environment jsdom
// Image attachments open a full-size preview dialog (the bubble keeps its bounded thumbnail).
import type { InboxAttachment } from '@spamkt/shared';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AttachmentView } from '../components/inbox/attachment-view';
import { polyfillDialog, renderScreen } from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(cleanup);

const attachment = (over: Partial<InboxAttachment> = {}): InboxAttachment => ({
  id: '0190b2c0-0000-7000-8000-000000000001',
  kind: 'photo',
  status: 'stored',
  mimeType: 'image/jpeg',
  sizeBytes: 1200,
  width: 320,
  height: 240,
  fileName: null,
  url: 'https://media.spa.localhost/tenants/t/full.jpg?sig=1',
  thumbnailUrl: 'https://media.spa.localhost/tenants/t/thumb.jpg?sig=1',
  errorCode: null,
  ...over,
});

describe('AttachmentView image preview', () => {
  it('opens the full image in a dialog and closes it', () => {
    renderScreen(<AttachmentView attachment={attachment()} onReload={vi.fn()} />);
    const open = screen.getByRole('button', { name: 'Xem ảnh' });
    expect(within(open).getByAltText('Ảnh khách gửi').getAttribute('src')).toBe(
      'https://media.spa.localhost/tenants/t/thumb.jpg?sig=1',
    );
    fireEvent.click(open);
    const dialog = screen.getByRole('dialog', { name: 'Xem ảnh' });
    expect(within(dialog).getByAltText('Ảnh khách gửi').getAttribute('src')).toBe(
      'https://media.spa.localhost/tenants/t/full.jpg?sig=1',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('also opens a sticker preview from its stored image', () => {
    renderScreen(
      <AttachmentView
        attachment={attachment({ kind: 'sticker', width: 64, height: 64 })}
        onReload={vi.fn()}
        sticker
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Xem ảnh' }));
    expect(screen.getByRole('dialog', { name: 'Xem ảnh' })).toBeTruthy();
  });
});
