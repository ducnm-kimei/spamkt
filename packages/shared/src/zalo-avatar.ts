// S26-01 (CLAUDE.md invariant 5): one place that decides whether a Zalo avatar URL is storable.
// The URL is only a *source*; the bytes are fetched later through the media-fetch guard (S26-02).
// Pure and total: any input that is not a clean https URL on a Zalo CDN host becomes null, nothing
// is logged and nothing throws (the URL may carry a signed token, so it never reaches an error).
import { z } from 'zod';
import { ZALO_CDN_HOST_SUFFIXES } from './media-fetch.ts';

export const ZALO_AVATAR_URL_MAX = 2000;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// `:443` is dropped by the URL parser, so a port is also looked for in the raw authority.
const RAW_PORT = /^https:\/\/[^/?#]*:\d*(?:[/?#]|$)/i;

export function normalizeZaloAvatarUrl(input: unknown): string | null {
  try {
    if (typeof input !== 'string' || input.length > ZALO_AVATAR_URL_MAX) return null;
    if (CONTROL_CHARS.test(input) || RAW_PORT.test(input)) return null;
    const u = URL.parse(input);
    if (u === null || u.protocol !== 'https:') return null;
    if (u.username !== '' || u.password !== '' || u.port !== '') return null;
    const host = u.hostname;
    if (!ZALO_CDN_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) return null;
    u.hash = '';
    const out = u.href;
    return out.length > ZALO_AVATAR_URL_MAX ? null : out;
  } catch {
    return null;
  }
}

/** Zod field for gateway/API payloads: anything unusable becomes null. Not `z.url()` (it accepts too much). */
export const zaloAvatarUrlField = z
  .unknown()
  .optional()
  .transform((v) => normalizeZaloAvatarUrl(v));

/** S26-02c: the 5-minute signed read URL of a cached avatar, or null (never a Zalo CDN URL). */
export const avatarViewUrlSchema = z.url({ protocol: /^https?$/ }).nullable();
