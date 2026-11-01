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

/**
 * An absolute URL on the host the visitor used. `request.url` can carry the internal origin of the
 * Node server behind the proxy (http://0.0.0.0:3000), so the public origin is rebuilt from the Host
 * header and X-Forwarded-Proto (Caddy sets both); only http and https are accepted.
 */
export function publicUrl(
  path: string,
  hostHeader: string | null | undefined,
  forwardedProto: string | null | undefined,
  fallbackProto: string,
): URL {
  const proto = (forwardedProto ?? '').split(',')[0]!.trim().toLowerCase();
  const scheme = proto === 'http' || proto === 'https' ? proto : fallbackProto.replace(/:$/, '');
  const host = (hostHeader ?? '').trim();
  // A Host header that is not a plain host[:port] would build a different origin: ignore it.
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return new URL(path, `${scheme}://invalid.invalid`);
  return new URL(path, `${scheme}://${host}`);
}

let warned = false;
/** Warn once when a production server has no PLATFORM_HOST: /quan-tri is then closed everywhere. */
export function warnIfPlatformHostMissing(
  env: { NODE_ENV?: string; PLATFORM_HOST?: string },
  warn: (message: string) => void,
): void {
  if (warned || env.NODE_ENV !== 'production' || hostnameOf(env.PLATFORM_HOST) !== '') return;
  warned = true;
  warn('PLATFORM_HOST is not set: the Super Admin area (/quan-tri) is closed on every host.');
}

/** For tests. */
export function resetPlatformHostWarning(): void {
  warned = false;
}
