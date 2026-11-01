import { Suspense, type ReactNode } from 'react';
import { AppShell } from '../../../components/app/app-shell';

// Signed-in area: the shell waits for the session, sends anonymous visitors to /dang-nhap and
// draws the frame (top bar, menu by permission, branch selector) around the page.
export default function AppLayout({ children }: Readonly<{ children: ReactNode }>) {
  // useSearchParams in the shell needs a Suspense boundary for static prerendering.
  return (
    <Suspense fallback={null}>
      <AppShell>{children}</AppShell>
    </Suspense>
  );
}
