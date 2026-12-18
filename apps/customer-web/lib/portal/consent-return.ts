// Server-safe on purpose: no 'use client', because the /dong-y server page calls it.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where the consent screen returns to: a package page for a well-formed id, else the list. */
export function consentReturnPath(goi: string | string[] | undefined): string {
  return typeof goi === 'string' && UUID_RE.test(goi)
    ? `/lieu-trinh/${goi.toLowerCase()}`
    : '/lieu-trinh';
}
