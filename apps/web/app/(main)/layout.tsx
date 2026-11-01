import type { ReactNode } from 'react';
import { AuthProvider } from '../../lib/auth/auth-provider';

// Every page that talks to the tenant API (login, activation, the app itself) shares one session:
// a login on /dang-nhap must still be there after a client-side navigation into the app.
export default function MainLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <AuthProvider>{children}</AuthProvider>;
}
