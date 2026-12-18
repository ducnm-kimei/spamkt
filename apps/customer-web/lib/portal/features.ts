'use client';
// Feature flags the public home reports. Fail-closed: anything but a literal `true` is off.
import { usePublicHome } from './public';

export function useFeatures(): { phase2: boolean; pending: boolean } {
  const home = usePublicHome();
  const f: { phase2?: unknown } | undefined = home.data?.features;
  return { phase2: f?.phase2 === true, pending: home.isPending };
}
