// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthProvider, useAuthSession, useAuthStatus } from '../lib/auth/auth-provider';

afterEach(cleanup);

function Probe() {
  const status = useAuthStatus();
  const session = useAuthSession();
  return (
    <>
      <p>{status}</p>
      <button onClick={() => session.establish('T')}>login</button>
      <button onClick={() => session.end()}>end</button>
    </>
  );
}

describe('AuthProvider', () => {
  it('follows the session status and drops cached data at every change of identity', () => {
    const client = new QueryClient();
    client.setQueryData(['tenant', 'a'], 'secret');
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText('unknown')).toBeTruthy();
    act(() => screen.getByText('login').click());
    expect(screen.getByText('authenticated')).toBeTruthy();
    expect(client.getQueryData(['tenant', 'a'])).toBeUndefined();
    client.setQueryData(['tenant', 'b'], 'more');
    act(() => screen.getByText('end').click());
    expect(screen.getByText('anonymous')).toBeTruthy();
    expect(client.getQueryData(['tenant', 'b'])).toBeUndefined();
  });

  it('refuses to be used outside the provider', () => {
    expect(() => render(<Probe />)).toThrow(/AuthProvider/);
  });
});
