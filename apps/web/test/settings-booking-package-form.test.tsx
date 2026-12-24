// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { polyfillDialog, problem, uid } from './helpers/api-harness';
import { pkgGets, pkgOf, pkgPatches, pkgPosts, setup } from './helpers/package-catalog-setup';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
beforeEach(() => {
  window.history.replaceState(null, '', '#booking-setup-services');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function openNew() {
  await screen.findByText('Gói 50');
  fireEvent.click(screen.getByRole('button', { name: 'Thêm gói' }));
  return screen.findByRole('dialog', { name: 'Thêm gói dịch vụ' });
}
async function openEdit(name = 'Gói 50') {
  await screen.findByText(name);
  fireEvent.click(
    within(screen.getByText(name).closest('li')!).getByRole('button', { name: 'Sửa' }),
  );
  return screen.findByRole('dialog', { name: 'Sửa gói dịch vụ' });
}
const save = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));

describe('package form rows', () => {
  it('starts with one default row and labelled fields', async () => {
    setup();
    const dialog = await openNew();
    for (const label of ['Tên gói', 'Mô tả gói', 'Dịch vụ 1', 'Số buổi 1'])
      expect(within(dialog).getByLabelText(label)).toBeTruthy();
    expect((within(dialog).getByLabelText('Số buổi 1') as HTMLInputElement).value).toBe('1');
    expect(within(dialog).getByText('1/5 dòng')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Xóa dòng 1' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('caps at 5 rows and hides chosen services from other rows', async () => {
    setup();
    const dialog = await openNew();
    type('Dịch vụ 1', uid(40));
    for (let i = 0; i < 4; i++)
      fireEvent.click(within(dialog).getByRole('button', { name: 'Thêm dòng dịch vụ' }));
    expect(within(dialog).getByText('5/5 dòng')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Thêm dòng dịch vụ' })).toHaveProperty(
      'disabled',
      true,
    );
    const second = within(within(dialog).getByLabelText('Dịch vụ 2')).queryByRole('option', {
      name: 'Chăm sóc da',
    });
    expect(second).toBeNull();
    expect(
      within(within(dialog).getByLabelText('Dịch vụ 1')).getByRole('option', {
        name: 'Chăm sóc da',
      }),
    ).toBeTruthy();
  });
});

describe('package form create', () => {
  it('posts the parsed body without sortOrder', async () => {
    const calls = setup();
    const dialog = await openNew();
    type('Tên gói', '  Gói mới ');
    type('Dịch vụ 1', uid(42));
    type('Số buổi 1', '5');
    save(dialog);
    await waitFor(() => expect(pkgPosts(calls)).toHaveLength(1));
    expect(pkgPosts(calls)[0]!.body).toEqual({
      name: 'Gói mới',
      description: null,
      referencePriceVnd: null,
      items: [{ serviceId: uid(42), sessionsIncluded: 5 }],
    });
    await screen.findByText('Đã lưu gói');
  });

  it.each([
    ['name', 'Tên gói', () => undefined],
    ['no service', 'Dịch vụ 1', () => type('Tên gói', 'A')],
    [
      'sessions 0',
      'Số buổi 1',
      () => {
        type('Tên gói', 'A');
        type('Dịch vụ 1', uid(40));
        type('Số buổi 1', '0');
      },
    ],
    [
      'sessions 101',
      'Số buổi 1',
      () => {
        type('Tên gói', 'A');
        type('Dịch vụ 1', uid(40));
        type('Số buổi 1', '101');
      },
    ],
  ])('blocks %s with aria-invalid, focus and no POST', async (_n, label, prepare) => {
    const calls = setup();
    const dialog = await openNew();
    prepare();
    save(dialog);
    const control = await within(dialog).findByLabelText(label);
    await waitFor(() => expect(control.getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe(control);
    expect(within(dialog).getAllByRole('alert').length).toBeGreaterThan(0);
    expect(pkgPosts(calls)).toHaveLength(0);
  });

  it('shows the name-taken error on 409 NAME_TAKEN', async () => {
    setup({ writeError: () => problem(409, 'SERVICE_PACKAGE_NAME_TAKEN') });
    const dialog = await openNew();
    type('Tên gói', 'A');
    type('Dịch vụ 1', uid(40));
    save(dialog);
    await screen.findByText('Tên gói này đang được dùng.');
  });

  it('shows serviceInvalid on 422 SERVICE_INVALID', async () => {
    setup({ writeError: () => problem(422, 'SERVICE_PACKAGE_SERVICE_INVALID') });
    const dialog = await openNew();
    type('Tên gói', 'A');
    type('Dịch vụ 1', uid(40));
    save(dialog);
    await screen.findByText('Có dịch vụ trong gói không còn dùng được.');
  });

  it('reports a services list failure', async () => {
    setup({ servicesError: () => problem(403, 'FORBIDDEN') });
    await openNew();
    await screen.findByText('Bạn không có quyền quản lý gói dịch vụ.');
  });
});

describe('package form edit', () => {
  it('sends only the changed field with the version', async () => {
    const calls = setup();
    const dialog = await openEdit();
    type('Tên gói', 'Gói đổi tên');
    save(dialog);
    await waitFor(() => expect(pkgPatches(calls)).toHaveLength(1));
    expect(pkgPatches(calls)[0]!.body).toEqual({ version: 2, name: 'Gói đổi tên' });
  });

  const timePkg = () =>
    pkgOf(50, {
      kind: 'time',
      validDays: 90,
      items: [
        {
          serviceId: uid(40),
          serviceName: 'Chăm sóc da',
          serviceStatus: 'active',
          sessionsIncluded: null,
        },
      ],
    });

  it('renames a time package with one PATCH of the name only', async () => {
    const calls = setup({ items: [timePkg()] });
    const dialog = await openEdit();
    expect((within(dialog).getByLabelText('Loại gói') as HTMLSelectElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText('Số buổi 1') as HTMLInputElement).disabled).toBe(true);
    type('Tên gói', 'Gói đổi tên');
    save(dialog);
    await waitFor(() => expect(pkgPatches(calls)).toHaveLength(1));
    expect(pkgPatches(calls)[0]!.body).toEqual({ version: 2, name: 'Gói đổi tên' });
  });

  it.each(['', '3651'])('blocks a time package with %j days at the field', async (days) => {
    const calls = setup();
    const dialog = await openNew();
    type('Tên gói', 'A');
    type('Loại gói', 'time');
    type('Dịch vụ 1', uid(40));
    type(/^Số ngày hiệu lực/, days);
    save(dialog);
    const control = within(dialog).getByLabelText(/^Số ngày hiệu lực/);
    await waitFor(() => expect(control.getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe(control);
    expect(pkgPosts(calls)).toHaveLength(0);
  });

  it('closes without a request when nothing changed', async () => {
    const calls = setup();
    const dialog = await openEdit();
    save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(pkgPatches(calls)).toHaveLength(0);
  });

  it('blocks a row whose service is archived', async () => {
    const calls = setup({
      items: [
        pkgOf(50, {
          items: [
            {
              serviceId: uid(46),
              serviceName: 'Peel cũ',
              serviceStatus: 'archived',
              sessionsIncluded: 2,
            },
          ],
        }),
      ],
    });
    const dialog = await openEdit();
    expect(within(dialog).getByRole('option', { name: 'Peel cũ (đã lưu trữ)' })).toBeTruthy();
    type('Số buổi 1', '3');
    save(dialog);
    await waitFor(() =>
      expect(within(dialog).getByLabelText('Dịch vụ 1').getAttribute('aria-invalid')).toBe('true'),
    );
    expect(pkgPatches(calls)).toHaveLength(0);
  });

  it('reloads on a version conflict and saves with the new version', async () => {
    let first = true;
    const calls = setup({
      writeError: () => {
        if (!first) return undefined;
        first = false;
        return problem(409, 'VERSION_CONFLICT');
      },
    });
    const dialog = await openEdit();
    type('Tên gói', 'Đổi 1');
    save(dialog);
    await screen.findByText('Gói vừa được người khác sửa. Hãy tải lại.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(pkgGets(calls).length).toBeGreaterThan(1));
    await waitFor(() =>
      expect(screen.queryByText('Gói vừa được người khác sửa. Hãy tải lại.')).toBeNull(),
    );
    type('Tên gói', 'Đổi 2');
    save(dialog);
    await waitFor(() => expect(pkgPatches(calls)).toHaveLength(2));
    expect(pkgPatches(calls)[1]!.body).toMatchObject({ name: 'Đổi 2' });
  });

  it('closes the dialog when the package is gone after reload', async () => {
    let gone = false;
    const calls = setup({
      writeError: () => {
        gone = true;
        return problem(409, 'VERSION_CONFLICT');
      },
      loadError: () => (gone ? emptyList() : undefined),
    });
    void calls;
    const dialog = await openEdit();
    type('Tên gói', 'X');
    save(dialog);
    await screen.findByText('Gói vừa được người khác sửa. Hãy tải lại.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tải lại' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Sửa gói dịch vụ' })).toBeNull(),
    );
  });
});

function emptyList() {
  return new Response(JSON.stringify({ items: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
