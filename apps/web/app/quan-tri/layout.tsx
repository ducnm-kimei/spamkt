import type { ReactNode } from 'react';
import { AuthProvider } from '../../lib/auth/auth-provider';

// The Super Admin area has its own session (cookie and token), apart from the tenant one.
export default function PlatformLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <AuthProvider kind="platform">{children}</AuthProvider>;
}
