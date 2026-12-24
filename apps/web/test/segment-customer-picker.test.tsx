// @vitest-environment jsdom
// S18-07b: pick or exclude customers in the segment editor (search, lookup, 200 cap).
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SegmentCustomerPicker } from '../components/campaign/segment-customer-picker';
import { json, mockApi, problem, renderScreen, uid, type Call } from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const cid = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const many = (count: number, start: number) =>
  Array.from({ length: count }, (_, i) => cid(start + i));
const customer = (id: string, name: string | null, phone: string | null) => ({
  id,
  name,
  phone,
  tags: [],
  source: 'manual',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-11-20T03:00:00.000Z',
  avatarUrl: null,
  saleAssignees: [],
});
const LAN = customer(uid(70), 'Lan', '09xx xxx 123');
const searchResponse = (items: unknown[] = [LAN]) => json({ items, nextCursor: null });

function Harness({
  kind = 'include',
  initialIds = [],
  savedIds = [],
  otherIds = [],
  onlyIncluded = false,
}: Readonly<{
  kind?: 'include' | 'exclude';
  initialIds?: string[];
  savedIds?: string[];
  otherIds?: string[];
  onlyIncluded?: boolean;
}>) {
  const [ids, setIds] = useState(initialIds);
  return (
    <SegmentCustomerPicker
      kind={kind}
      ids={ids}
      savedIds={savedIds}
      otherIds={otherIds}
      onlyIncluded={onlyIncluded}
      onAdd={(id) => setIds((cur) => (cur.includes(id) ? cur : [...cur, id]))}
      onRemove={(id) => setIds((cur) => cur.filter((v) => v !== id))}
    />
  );
}

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const searchBox = (title = 'Khách chỉ định') =>
  screen.getByLabelText(`Tìm khách cho ${title} (tên hoặc SĐT)`);
const resultButton = () => screen.getByRole('button', { name: /Lan · 09xx xxx 123/ });

describe('segment customer picker', () => {
  it('searches after two trimmed characters and the debounce', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/customers' && c.method === 'GET') return searchResponse();
      return undefined;
    });
    renderScreen(<Harness />);
    const box = searchBox();
    expect((box as HTMLInputElement).type).toBe('search');
    expect(screen.getByText('Được thêm vào kết quả của bộ lọc.')).toBeTruthy();
    expect(screen.getByText('Nhập ít nhất 2 ký tự.')).toBeTruthy();
    await userEvent.type(box, 'L');
    await wait(350);
    expect(calls.filter((c) => c.path === '/customers')).toHaveLength(0);
    await userEvent.type(box, 'an');
    const searched = await waitFor(() => {
      const found = calls.filter((c) => c.path === '/customers');
      expect(found).toHaveLength(1);
      return found[0] as Call;
    });
    expect(searched.search).toContain('q=Lan');
    expect(searched.search).toContain('limit=10');
    expect(searched.search).not.toContain('branchIds');
    expect(await screen.findByRole('button', { name: /Lan · 09xx xxx 123/ })).toBeTruthy();
  });

  it('adds a customer, marks it selected and removes it, keeping input focus', async () => {
    mockApi((c) => {
      if (c.path === '/customers' && c.method === 'GET') return searchResponse();
      return undefined;
    });
    renderScreen(<Harness />);
    const box = searchBox();
    await userEvent.type(box, 'Lan');
    await userEvent.click(await screen.findByRole('button', { name: /Lan · 09xx xxx 123/ }));
    expect(screen.getByText('1/200 khách')).toBeTruthy();
    const remove = screen.getByRole('button', { name: 'Bỏ Lan' });
    const chip = remove.closest('li');
    expect(chip?.textContent).toContain('Lan');
    expect(chip?.textContent).toContain('09xx xxx 123');
    expect(document.activeElement).toBe(box);
    await waitFor(() => expect(resultButton().hasAttribute('disabled')).toBe(true));
    expect(screen.getByText('Đã chọn')).toBeTruthy();
    await userEvent.click(remove);
    expect(screen.getByText('0/200 khách')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Bỏ Lan' })).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it('resolves saved ids with one lookup request', async () => {
    const a = uid(70);
    const b = uid(71);
    const calls = mockApi((c) => {
      if (c.path === '/customers/lookup' && c.method === 'POST') {
        return json({
          items: [
            { id: a, name: 'Lan', phone: '09xx xxx 123' },
            { id: b, name: null, phone: null },
          ],
        });
      }
      return undefined;
    });
    const view = renderScreen(<Harness initialIds={[a, b]} savedIds={[a, b]} />);
    expect(await screen.findByRole('button', { name: 'Bỏ Lan' })).toBeTruthy();
    const lookup = calls.filter((c) => c.path === '/customers/lookup');
    expect(lookup).toHaveLength(1);
    expect(lookup[0]?.body).toEqual({ ids: [a, b] });
    expect(screen.getByRole('button', { name: 'Bỏ Lan' }).closest('li')?.textContent).toContain(
      '09xx xxx 123',
    );
    expect(screen.getByRole('button', { name: 'Bỏ Khách chưa có tên' })).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/\b0\d{9}\b/);
  });

  it('marks an omitted lookup id as unavailable and still lets it be removed', async () => {
    const a = uid(70);
    mockApi((c) => {
      if (c.path === '/customers/lookup' && c.method === 'POST') return json({ items: [] });
      return undefined;
    });
    renderScreen(<Harness initialIds={[a]} savedIds={[a]} />);
    expect(await screen.findByText('Khách không còn khả dụng')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Bỏ Khách không còn khả dụng' }));
    expect(screen.getByText('0/200 khách')).toBeTruthy();
  });

  it('announces a customer moved from the other list', async () => {
    const a = uid(70);
    mockApi((c) => {
      if (c.path === '/customers' && c.method === 'GET') return searchResponse();
      return undefined;
    });
    renderScreen(<Harness kind="exclude" otherIds={[a]} />);
    expect(screen.getByText('Không nhận campaign dù khớp bộ lọc.')).toBeTruthy();
    await userEvent.type(searchBox('Loại trừ'), 'Lan');
    await userEvent.click(await screen.findByRole('button', { name: /Lan · 09xx xxx 123/ }));
    const moved = await screen.findByText('Đã chuyển Lan sang Loại trừ.');
    expect(moved.getAttribute('aria-live')).toBe('polite');
    expect(screen.getByText('1/200 khách')).toBeTruthy();
  });

  it('disables results at the 200 customer cap', async () => {
    mockApi((c) => {
      if (c.path === '/customers' && c.method === 'GET') return searchResponse();
      return undefined;
    });
    renderScreen(<Harness initialIds={many(200, 1000)} />);
    expect(screen.getByText('200/200 khách')).toBeTruthy();
    expect(screen.getByText('Đã đạt tối đa 200 khách.')).toBeTruthy();
    await userEvent.type(searchBox(), 'Lan');
    expect(
      (await screen.findByRole('button', { name: /Lan · 09xx/ })).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('shows a danger notice when the search fails', async () => {
    mockApi((c) => {
      if (c.path === '/customers' && c.method === 'GET') return problem(500, 'INTERNAL');
      return undefined;
    });
    renderScreen(<Harness />);
    await userEvent.type(searchBox(), 'Lan');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Chưa thực hiện được. Thử lại sau ít phút.',
    );
  });

  it('says when the search finds nothing and explains onlyIncluded', async () => {
    mockApi((c) => {
      if (c.path === '/customers' && c.method === 'GET') return searchResponse([]);
      return undefined;
    });
    renderScreen(<Harness onlyIncluded />);
    expect(screen.getByText('Chưa có điều kiện lọc: chỉ gửi cho khách chỉ định.')).toBeTruthy();
    await userEvent.type(searchBox(), 'Lan');
    expect(await screen.findByText('Không tìm thấy khách.')).toBeTruthy();
  });
});
