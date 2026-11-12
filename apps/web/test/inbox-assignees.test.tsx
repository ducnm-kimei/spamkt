// @vitest-environment jsdom
// S3-17h; US-INB-10; brainstorm §3.8; invariants 2, 3: the assignee section and its dialog. The
// buttons follow the server flag `canAssign`; the picker reads only …/assignees/candidates.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AssigneeChips, AssigneeSection } from '../components/inbox/assignee-section';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const ID = uid(50);
const BASE = `/conversations/${ID}/assignees`;
const LAN = {
  userId: uid(11),
  name: 'Lan',
  kind: 'sale',
  mode: 'manual',
  assignedAt: '2026-11-01T00:00:00Z',
};
const HOA = {
  userId: uid(12),
  name: 'Hoa',
  kind: 'technician',
  mode: 'manual',
  assignedAt: '2026-11-01T00:00:00Z',
};
const MINH = { userId: uid(13), name: 'Minh' };

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function api(canAssign: boolean, items: unknown[], extra?: (c: Call) => Response | undefined) {
  return mockApi((c) => {
    const own = extra?.(c);
    if (own) return own;
    if (c.path === BASE && c.method === 'GET') return json({ items, canAssign });
    if (c.path === `${BASE}/candidates`) return json({ items: [MINH] });
    return undefined;
  });
}
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');

describe('AssigneeChips', () => {
  it('shows "Lan (Sale) · Hoa (KTV)" and the empty sentence', () => {
    renderScreen(<AssigneeChips items={[LAN, HOA] as never} />);
    expect(screen.getByText('Lan (Sale) · Hoa (KTV)')).toBeTruthy();
    cleanup();
    renderScreen(<AssigneeChips items={[]} />);
    expect(screen.getByText('Chưa có người phụ trách')).toBeTruthy();
  });
});

describe('AssigneeSection without canAssign', () => {
  it.each(['Sale', 'KTV', 'custom chỉ chat.view'])(
    '%s: no buttons, no candidates call',
    async () => {
      const calls = api(false, [LAN]);
      renderScreen(<AssigneeSection conversationId={ID} />);
      expect(await screen.findByText('Bạn không có quyền gán hội thoại')).toBeTruthy();
      expect(screen.getByText('Lan')).toBeTruthy();
      for (const name of [/^Thêm/, /^Đổi/, /^Gỡ/]) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(calls.some((c) => c.path.endsWith('/candidates'))).toBe(false);
    },
  );
});

describe('AssigneeSection with canAssign', () => {
  it('searches after the debounce, then adds a sale', async () => {
    const calls = api(true, [HOA], (c) =>
      c.method === 'POST' && c.path === BASE
        ? json({ ...LAN, userId: MINH.userId }, 201)
        : undefined,
    );
    renderScreen(<AssigneeSection conversationId={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm người phụ trách' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'Mi' } });
    await waitFor(() =>
      expect(calls.some((c) => c.path === `${BASE}/candidates` && c.search === '?q=Mi')).toBe(true),
    );
    await userEvent.click(await within(dialog).findByRole('radio', { name: 'Minh' }));
    expect(within(dialog).getByRole('combobox')).toHaveProperty('value', 'sale');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      path: BASE,
      body: { userId: MINH.userId, kind: 'sale' },
    });
  });

  it('transfers with toUserId', async () => {
    const calls = api(true, [LAN, HOA], (c) =>
      c.method === 'POST'
        ? json({ ...MINH, kind: 'sale', mode: 'manual', assignedAt: LAN.assignedAt })
        : undefined,
    );
    renderScreen(<AssigneeSection conversationId={ID} />);
    await userEvent.click((await screen.findAllByRole('button', { name: /^Đổi/ }))[0]!);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('radio', { name: 'Minh' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      path: `${BASE}/${LAN.userId}/transfer`,
      body: { toUserId: MINH.userId },
    });
  });

  it('removes after a confirmation', async () => {
    const calls = api(true, [LAN]);
    renderScreen(<AssigneeSection conversationId={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: /^Gỡ/ }));
    expect(await screen.findByText('Gỡ Lan khỏi khách này?')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
    const confirm = screen.getAllByRole('button', { name: 'Gỡ' }).at(-1)!;
    await userEvent.click(confirm);
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ method: 'DELETE', path: `${BASE}/${LAN.userId}` });
  });

  it('422: says the person cannot see the conversation', async () => {
    api(true, [], (c) => (c.method === 'POST' ? problem(422, 'ASSIGNEE_NOT_ELIGIBLE') : undefined));
    renderScreen(<AssigneeSection conversationId={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Thêm người phụ trách' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('radio', { name: 'Minh' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('Nhân viên này không xem được hội thoại này.')).toBeTruthy();
  });

  it('404: says it changed and "Tải lại" reads the list again', async () => {
    const calls = api(true, [LAN], (c) =>
      c.method === 'DELETE' ? problem(404, 'NOT_FOUND') : undefined,
    );
    renderScreen(<AssigneeSection conversationId={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: /^Gỡ/ }));
    await userEvent.click(screen.getAllByRole('button', { name: 'Gỡ' }).at(-1)!);
    expect(await screen.findByText('Người phụ trách vừa thay đổi.')).toBeTruthy();
    const reads = () => calls.filter((c) => c.method === 'GET' && c.path === BASE).length;
    const before = reads();
    await userEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});
