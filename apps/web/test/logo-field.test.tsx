// @vitest-environment jsdom
// S1-19d: logo upload (slot, direct storage POST, attach) and removal.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { messages } from '../lib/i18n';
import { LogoField } from '../components/settings/logo-field';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const tenant = (logoUrl: string | null) => ({
  id: uid(70),
  name: 'Spa',
  slug: 'spa',
  defaultHostname: null,
  logoUrl,
  settings: { loginOtp: 'off', brandColor: null },
});
const STORAGE = 'http://storage.test/spamkt';

/** Scripts the API and the storage slot (the storage URL is a different origin than /api). */
function setup(
  options: {
    logoUrl?: string | null;
    storage?: () => Response;
    attach?: () => Response;
    slot?: () => Response;
  } = {},
) {
  const storageCalls: { url: string; fields: string[]; last: string }[] = [];
  const calls = mockApi((c: Call) => {
    if (c.path === '/tenant' && c.method === 'GET') return json(tenant(options.logoUrl ?? null));
    if (c.path === '/tenant/logo-upload')
      return (
        options.slot?.() ??
        json({
          url: STORAGE,
          fields: { key: 'tenants/x/logo', policy: 'p' },
          key: 'tenants/x/logo',
          expiresAt: '2026-11-01T00:05:00Z',
        })
      );
    if (c.path === '/tenant/logo' && c.method === 'POST')
      return options.attach?.() ?? json(tenant('http://signed.test/logo.png'));
    if (c.path === '/tenant/logo' && c.method === 'DELETE') return json(tenant(null));
    return undefined;
  });
  const apiFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(STORAGE)) {
      const form = init?.body as FormData;
      const keys = [...form.keys()];
      storageCalls.push({ url, fields: keys, last: keys[keys.length - 1]! });
      return options.storage?.() ?? new Response(null, { status: 204 });
    }
    return apiFetch(input, init);
  });
  return { calls, storageCalls };
}
const png = (size = 10) => new File([new Uint8Array(size)], 'logo.png', { type: 'image/png' });
const pick = (file: File) =>
  userEvent.upload(screen.getByLabelText('Chọn ảnh', { selector: 'input' }), file);

describe('LogoField', () => {
  it('uploads straight to the storage slot with the file last, then attaches the key', async () => {
    const { calls, storageCalls } = setup();
    renderScreen(<LogoField />);
    await screen.findByText('Chưa có logo.');
    await pick(png());
    expect(await screen.findByAltText('Logo của spa')).toBeTruthy();
    expect(storageCalls).toHaveLength(1);
    expect(storageCalls[0]!.last).toBe('file');
    expect(calls.find((c) => c.path === '/tenant/logo-upload')?.body).toEqual({
      contentType: 'image/png',
    });
    expect(calls.find((c) => c.path === '/tenant/logo' && c.method === 'POST')?.body).toEqual({
      key: 'tenants/x/logo',
    });
  });

  it('rejects a wrong type or an oversize file before any request', async () => {
    const { calls } = setup();
    renderScreen(<LogoField />);
    await screen.findByText('Chưa có logo.');
    await userEvent.upload(
      screen.getByLabelText('Chọn ảnh', { selector: 'input' }),
      new File(['x'], 'a.gif', { type: 'image/gif' }),
      { applyAccept: false },
    );
    expect((await screen.findByRole('alert')).textContent).toContain('PNG, JPEG hoặc WebP');
    await pick(png(1024 * 1024 + 1));
    expect((await screen.findByRole('alert')).textContent).toContain('lớn hơn 1 MiB');
    expect(calls.some((c) => c.path === '/tenant/logo-upload')).toBe(false);
  });

  it.each([
    ['no logo', null],
    ['a logo', 'http://signed.test/logo.png'],
  ])('shows the reinstall note with %s, outside the input description', async (_n, logoUrl) => {
    setup({ logoUrl });
    renderScreen(<LogoField />);
    const note = await screen.findByText(messages.settings.logo.reinstallNote);
    const input = screen.getByLabelText('Chọn ảnh', { selector: 'input' });
    const described = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toBe(messages.settings.logo.hint);
    expect(described?.contains(note)).toBe(false);
  });

  it('keeps the note next to an error row', async () => {
    setup();
    renderScreen(<LogoField />);
    await screen.findByText('Chưa có logo.');
    await userEvent.upload(
      screen.getByLabelText('Chọn ảnh', { selector: 'input' }),
      new File(['x'], 'a.gif', { type: 'image/gif' }),
      { applyAccept: false },
    );
    expect((await screen.findByRole('alert')).textContent).toContain('PNG, JPEG hoặc WebP');
    expect(screen.getByText(messages.settings.logo.reinstallNote)).toBeTruthy();
  });

  /** Runs one failing upload and returns the alert text; fails if anything is logged. */
  async function failure(options: Parameters<typeof setup>[0]) {
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const ctx = setup(options);
    renderScreen(<LogoField />);
    await screen.findByText('Chưa có logo.');
    await pick(png());
    const text = (await screen.findByRole('alert')).textContent ?? '';
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    spies.forEach((spy) => spy.mockRestore());
    return { text, ...ctx };
  }
  const status = (code: number) => () => new Response(null, { status: code });

  it('says the storage is unreachable when the fetch rejects', async () => {
    const { text } = await failure({
      storage: () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(text).toContain('Không kết nối được');
  });

  it.each([400, 403, 499])('says the storage rejected the image on %i', async (code) => {
    const { text } = await failure({ storage: status(code) });
    expect(text).toContain('từ chối ảnh này');
  });

  it.each([500, 503])('says the storage is failing on %i', async (code) => {
    const { text } = await failure({ storage: status(code) });
    expect(text).toContain('đang lỗi');
  });

  it('says the storage is not ready when the API refuses the slot, without calling storage', async () => {
    const { text, storageCalls } = await failure({
      slot: () => problem(503, 'STORAGE_UNAVAILABLE'),
    });
    expect(text).toContain('chưa sẵn sàng');
    expect(storageCalls).toHaveLength(0);
  });

  it('says the storage is not ready when attaching returns STORAGE_UNAVAILABLE', async () => {
    const { text } = await failure({ attach: () => problem(503, 'STORAGE_UNAVAILABLE') });
    expect(text).toContain('chưa sẵn sàng');
  });

  it('keeps the LOGO_INVALID message', async () => {
    const { text } = await failure({ attach: () => problem(400, 'LOGO_INVALID') });
    expect(text).toContain('Ảnh không hợp lệ');
  });

  it('shows the generic message for any other API error', async () => {
    const { text } = await failure({ attach: () => problem(500, 'INTERNAL') });
    expect(text).toContain('Chưa cập nhật được logo');
  });

  it('shows four different messages for the four storage problems', async () => {
    const texts: string[] = [];
    const cases: Parameters<typeof setup>[0][] = [
      {
        storage: () => {
          throw new TypeError('Failed to fetch');
        },
      },
      { storage: status(403) },
      { storage: status(503) },
      { slot: () => problem(503, 'STORAGE_UNAVAILABLE') },
    ];
    for (const options of cases) {
      texts.push((await failure(options)).text);
      cleanup();
      vi.unstubAllGlobals();
    }
    expect(new Set(texts).size).toBe(4);
  });

  it('removes the logo only after confirmation', async () => {
    const { calls } = setup({ logoUrl: 'http://signed.test/logo.png' });
    renderScreen(<LogoField />);
    await userEvent.click(await screen.findByRole('button', { name: 'Gỡ logo' }));
    const dialog = await screen.findByRole('dialog', { name: 'Gỡ logo?' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Gỡ logo' }));
    await waitFor(() => expect(screen.getByText('Chưa có logo.')).toBeTruthy());
  });
});
