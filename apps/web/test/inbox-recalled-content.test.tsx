// @vitest-environment jsdom
import type { InboxMessage } from '@spamkt/shared';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageBubble, SendViewContext } from '../components/inbox/message-bubble';
import { json, mockApi, problem, renderScreen, uid } from './helpers/api-harness';

const message: InboxMessage = {
  id: uid(1),
  sentAt: '2026-11-01T00:00:00.000Z',
  direction: 'inbound',
  origin: 'customer',
  contentKind: 'text',
  text: null,
  recalled: true,
  sendStatus: null,
  sendError: null,
  externalMessageId: null,
  sentBy: null,
  senderName: null,
  attachments: [],
};
const original = {
  id: message.id,
  conversationId: uid(2),
  sentAt: message.sentAt,
  recalledAt: message.sentAt,
  direction: message.direction,
  origin: message.origin,
  contentKind: message.contentKind,
  text: '<b>x</b>',
  senderName: null,
  attachments: [],
};
function show(canViewRecalled = true, recalled = true, id = uid(2)) {
  return renderScreen(
    <SendViewContext.Provider value={{ local: new Map(), canViewRecalled, conversationId: id }}>
      <MessageBubble message={{ ...message, recalled }} group={false} onReload={() => undefined} />
    </SendViewContext.Provider>,
  );
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('recalled content', () => {
  it.each([
    [false, true],
    [true, false],
  ])('hides the action for flag %s / recalled %s', (flag, recalled) => {
    show(flag, recalled);
    expect(screen.queryByRole('button', { name: 'Xem nội dung gốc' })).toBeNull();
  });
  it('reveals literal text with one POST, discards on hide and fetches again; keyboard works', async () => {
    const stored = vi.spyOn(Storage.prototype, 'setItem');
    const calls = mockApi(() => json(original));
    const user = userEvent.setup();
    show();
    await user.tab();
    const button = screen.getByRole('button', { name: 'Xem nội dung gốc' });
    expect(document.activeElement).toBe(button);
    expect(button.className).toContain('focus-visible:');
    expect(button.className).toContain('min-h-11');
    await user.keyboard('{Enter}');
    const text = await screen.findByText('<b>x</b>');
    expect(text.querySelector('b')).toBeNull();
    expect(screen.getByText('Nội dung gốc · đã ghi nhật ký xem')).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: `/conversations/${uid(2)}/messages/${uid(1)}/recalled-content`,
    });
    await user.click(screen.getByRole('button', { name: 'Ẩn' }));
    expect(screen.queryByText('<b>x</b>')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Xem nội dung gốc' }));
    await screen.findByText('<b>x</b>');
    expect(calls).toHaveLength(2);
    expect(stored).not.toHaveBeenCalled();
  });
  it.each([403, 404])('shows a generic error for %s', async (status) => {
    mockApi(() => problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND'));
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Xem nội dung gốc' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Không xem được nội dung gốc',
    );
    expect(document.body.textContent).not.toMatch(/PERMISSION_DENIED|NOT_FOUND/);
  });
  it('shows loading and clears content on unmount', async () => {
    let resolve!: (value: Response) => void;
    mockApi(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    const view = show();
    await userEvent.click(screen.getByRole('button', { name: 'Xem nội dung gốc' }));
    expect(screen.getByRole('status').textContent).toBe('Đang tải…');
    resolve(json(original));
    await screen.findByText('<b>x</b>');
    view.unmount();
    show(true, true, uid(3));
    await waitFor(() => expect(screen.queryByText('<b>x</b>')).toBeNull());
  });
});
