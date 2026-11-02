// Next 16 "proxy" (formerly middleware): keeps the Super Admin area and the tenant app on their own
// hosts. Page requests only; static files, the service worker and Next internals are excluded by
// the matcher. The API routes of the platform host are guarded by apps/api, not here.
import { NextResponse, type NextRequest } from 'next/server';
import {
  decidePage,
  PLATFORM_PATH,
  publicUrl,
  warnIfPlatformHostMissing,
} from './lib/platform-host';

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  // eslint-disable-next-line no-console -- one startup-style warning; the web app has no logger
  warnIfPlatformHostMissing(process.env, (message) => console.warn(message));
  const decision = decidePage(request.headers.get('host'), pathname, process.env.PLATFORM_HOST);
  if (decision === 'to-platform') {
    return NextResponse.redirect(
      publicUrl(
        PLATFORM_PATH,
        request.headers.get('host'),
        request.headers.get('x-forwarded-proto'),
        request.nextUrl.protocol,
      ),
    );
  }
  if (decision === 'not-found') {
    // Rewrite to a path that does not exist: Next renders app/not-found.tsx with a 404 status.
    return NextResponse.rewrite(new URL('/__not-found', request.url), { status: 404 });
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    '/((?!_next/|icons/|sw\\.js|workbox-|manifest\\.webmanifest|offline\\.html|favicon\\.ico).*)',
  ],
};
