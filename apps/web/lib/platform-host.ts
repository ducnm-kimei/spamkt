// Which area a request's Host belongs to. The Super Admin area lives on PLATFORM_HOST only and a
// tenant's pages never load there (and the reverse): apps/web/proxy.ts applies this to every page
// request. Pure, so it is tested without a server.
export const PLATFORM_PATH = '/quan-tri';

/** Host header without the port, lower-cased; '' when absent. */
export function hostnameOf(hostHeader: string | null | undefined): string {
  return (hostHeader ?? '').trim().toLowerCase().replace(/:\d+$/, '');
}

export type PageDecision = 'allow' | 'not-found' | 'to-platform';

/**
 * - On the platform host only /quan-tri/* is served; "/" goes there; everything else is a 404.
 * - On any other host /quan-tri/* is a 404.
 * With no platform host configured (production forgot it), /quan-tri is a 404 everywhere: closed.
 */
export function decidePage(
  hostHeader: string | null | undefined,
  pathname: string,
  platformHost: string | undefined,
): PageDecision {
  const host = hostnameOf(hostHeader);
  const platform = hostnameOf(platformHost);
  const inPlatformArea = pathname === PLATFORM_PATH || pathname.startsWith(`${PLATFORM_PATH}/`);
  const onPlatformHost = platform !== '' && host === platform;
  if (onPlatformHost) {
    if (inPlatformArea) return 'allow';
    return pathname === '/' ? 'to-platform' : 'not-found';
  }
  return inPlatformArea ? 'not-found' : 'allow';
}
