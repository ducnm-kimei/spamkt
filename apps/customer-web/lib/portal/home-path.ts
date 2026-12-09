/**
 * The public home endpoint, preloaded by app/page.tsx before the client bundle starts. Kept in a
 * module without 'use client': a server component importing a value from a client module gets an
 * opaque client reference, so the constant lives here and lib/portal/public.tsx re-exports it.
 */
export const HOME_API_PATH = '/api/portal/public/home';
