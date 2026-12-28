// @vitest-environment jsdom
// Campaign replies tab: what each customer answered and the link to that message.
import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CampaignReplies } from '../components/campaign/campaign-replies';
import { json, mockApi, renderScreen, uid } from './helpers/api-harness';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reply = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  shortId: 'abcd',
  name: `Khách ${n}`,
  phone: '09xx xxx 123',
  stepNo: 1,
  repliedAt: '2026-12-01T02:30:00.000Z',
  conversationId: uid(n + 10),
  messageId: uid(n + 20),
  contentKind: 'text',
  text: `Trả lời ${n}`,
  recalled: false,
  ...over,
});

describe('campaign replies', () => {
  it('shows the reply text and links to that message', async () => {
    mockApi(() =>
      json({
        items: [
          reply(1),
          reply(2, { contentKind: 'sticker', text: null }),
          reply(3, { conversationId: null, messageId: null, contentKind: null, text: null }),
        ],
        nextCursor: null,
      }),
    );
    renderScreen(<CampaignReplies campaignId={uid(101)} />);
    expect(await screen.findByText('Trả lời 1')).toBeTruthy();
    expect(screen.getByText('[Sticker]')).toBeTruthy();
    expect(screen.getByText('Bạn không có quyền xem nội dung.')).toBeTruthy();
    const links = screen.getAllByRole('link', { name: 'Mở hội thoại' });
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      `/hop-chat/${uid(11)}?tin=${uid(21)}`,
      `/hop-chat/${uid(12)}?tin=${uid(22)}`,
    ]);
  });

  it('says when nobody has replied', async () => {
    mockApi(() => json({ items: [], nextCursor: null }));
    renderScreen(<CampaignReplies campaignId={uid(101)} />);
    expect(await screen.findByText('Chưa có khách phản hồi.')).toBeTruthy();
  });
});
