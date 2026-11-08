// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import HomePage from '../app/(main)/(app)/page';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import { json } from './helpers/api-harness';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

function Session() {
  const session = useAuthSession();
  useEffect(() => {
    void session.ensure();
  }, [session]);
  return <HomePage />;
}
function renderHome(meResponse: () => Promise<Response>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(new Request(input, init).url).pathname;
      if (path === '/api/auth/refresh')
        return json({ accessToken: 'T', tokenType: 'Bearer', expiresIn: 900 });
      if (path === '/api/me') return meResponse();
      throw new Error(`Unexpected request: ${path}`);
    }),
  );
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AuthProvider>
          <Session />
        </AuthProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
}
beforeEach(() => replace.mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  [{ 'chat.view': { all: false, branchIds: [], assigned: true, own: false } }, '/hop-chat'],
  [{}, '/tai-khoan'],
])('replaces home according to permissions %j', async (permissions, path) => {
  renderHome(async () => json({ permissions }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith(path));
});

it('announces loading and waits for /me before replacing home', async () => {
  let respond!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  renderHome(() => pending);
  expect(screen.getByRole('status').textContent).toBe(messages.shell.loading);
  expect(replace).not.toHaveBeenCalled();
  respond(json({ permissions: {} }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/tai-khoan'));
});
