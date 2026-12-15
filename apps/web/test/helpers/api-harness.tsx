// Shared by the screen tests: a scripted fetch for the API, the providers, and a signed-in session.
// Nothing here reaches a real service.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { vi } from 'vitest';
import { ToastProvider } from '../../components/ui/toast';
import { AuthProvider, useAuthSession } from '../../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../../lib/i18n';

export const uid = (n: number) => `0190b2c0-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
export const problem = (status: number, code: string, headers: Record<string, string> = {}) =>
  new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'x',
      status,
      code,
      instance: '/',
      requestId: 'r',
    }),
    { status, headers: { 'Content-Type': 'application/json', ...headers } },
  );

/**
 * `headers`, `rawBody` and `bytes` are non-enumerable: readable by property access, invisible to
 * `toEqual`/`toStrictEqual`/`Object.keys`, and lost by object spread, `JSON.stringify` and
 * `structuredClone`.
 */
export interface Call {
  method: string;
  path: string;
  search: string;
  /**
   * Non-enumerable: readable as `call.headers[...]`, invisible to `toEqual`, spread and
   * `Object.keys`.
   */
  headers: Record<string, string>;
  body: Record<string, unknown>;
  /**
   * Non-JSON request body text (e.g. an image upload). Non-enumerable like `headers` and
   * `bytes`: readable as `call.rawBody`, invisible to `toEqual`, spread and `Object.keys`.
   */
  rawBody?: string;
  /** Non-JSON request body bytes. Non-enumerable, like `headers` and `rawBody`. */
  bytes?: Uint8Array;
}

function defineCall(
  core: { method: string; path: string; search: string; body: Record<string, unknown> },
  extra: { headers: Record<string, string>; bytes?: Uint8Array; rawBody?: string },
): Call {
  const call = { ...core };
  Object.defineProperties(call, {
    headers: { value: extra.headers, enumerable: false, writable: true, configurable: true },
    ...(extra.bytes
      ? { bytes: { value: extra.bytes, enumerable: false, writable: true, configurable: true } }
      : {}),
    ...(extra.rawBody !== undefined
      ? {
          rawBody: {
            value: extra.rawBody,
            enumerable: false,
            writable: true,
            configurable: true,
          },
        }
      : {}),
  });
  return call as Call;
}

/** Scripts fetch. `routes` returns a Response, or undefined for 204. */
export function mockApi(routes: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const bytes = new Uint8Array(await request.arrayBuffer());
      const text = new TextDecoder().decode(bytes);
      const jsonBody = (request.headers.get('content-type') ?? '').includes('application/json');
      const call = defineCall(
        {
          method: request.method,
          path: url.pathname.replace('/api', ''),
          search: url.search,
          body: jsonBody && text ? (JSON.parse(text) as Record<string, unknown>) : {},
        },
        {
          headers: Object.fromEntries(request.headers.entries()),
          ...(jsonBody ? {} : { bytes, ...(text ? { rawBody: text } : {}) }),
        },
      );
      calls.push(call);
      return (await routes(call)) ?? new Response(null, { status: 204 });
    }),
  );
  return calls;
}

function SignedIn({ children }: { children: ReactNode }) {
  useAuthSession().establish('T');
  return children;
}

export function renderScreen(ui: ReactNode, client?: QueryClient) {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider
        client={client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ToastProvider>
          <AuthProvider>
            <SignedIn>{ui}</SignedIn>
          </AuthProvider>
        </ToastProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
}

/** jsdom has <dialog> but not showModal/close. */
export function polyfillDialog() {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
}

const ALL = { all: true, branchIds: [], assigned: false, own: false };
export const roleOf = (n: number, name: string, systemKey: string | null = null) => ({
  id: uid(n),
  name,
  systemKey,
});

/** /me bodies: an owner, and a manager of branch 2 only. */
export const ownerMe = {
  user: { id: uid(1), fullName: 'Chủ Spa', email: 'owner@spa.vn', phoneMasked: null },
  isOwner: true,
  memberships: [{ branch: null, role: roleOf(30, 'Chủ sở hữu', 'owner') }],
  branches: [
    { id: uid(2), name: 'Cơ sở Q1' },
    { id: uid(3), name: 'Cơ sở Q3' },
  ],
  permissions: {
    'user.manage': ALL,
    'role.manage': ALL,
    'subscription.manage': ALL,
    'tenant.settings': ALL,
  },
};
export const managerMe = {
  user: { id: uid(4), fullName: 'Quản Lý', email: null, phoneMasked: '09xx xxx 111' },
  isOwner: false,
  memberships: [
    { branch: { id: uid(2), name: 'Cơ sở Q1' }, role: roleOf(31, 'Quản lý', 'manager') },
  ],
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions: { 'user.manage': { all: false, branchIds: [uid(2)], assigned: false, own: false } },
};
