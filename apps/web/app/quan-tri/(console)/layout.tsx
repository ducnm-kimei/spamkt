import type { ReactNode } from 'react';
import { PlatformShell } from '../../../components/platform/platform-shell';

// Everything in the console sits inside the signed-in frame; the login page does not.
export default function ConsoleLayout({ children }: Readonly<{ children: ReactNode }>) {
  return <PlatformShell>{children}</PlatformShell>;
}
