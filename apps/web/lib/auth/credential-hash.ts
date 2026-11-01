// Activation and reset links carry the one-time token after "#": the fragment is never sent to a
// server, written to an access log or put in a Referer header. The page reads it once, then removes
// it from the address bar so it stays out of history, bookmarks and screenshots.
import { credentialTokenSchema } from '@spamkt/shared';

/** The token in a `location.hash` value (`#<43 chars>`), or null when absent or malformed. */
export function readCredentialToken(hash: string): string | null {
  const parsed = credentialTokenSchema.safeParse(hash.startsWith('#') ? hash.slice(1) : hash);
  return parsed.success ? parsed.data : null;
}
