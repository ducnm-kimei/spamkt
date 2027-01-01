// In-app voice calls (S36-02; docs/plan/in-app-calling-spec.md). Optional: with no LIVEKIT_API_KEY
// the API starts and the call endpoints answer 503. Every value is trimmed; empty or blank = unset.
//   LIVEKIT_API_KEY          issuer of the room tokens
//   LIVEKIT_API_SECRET_FILE  path of a file holding the signing secret, at least 32 characters
//   CF_TURN_KEY_ID           optional on top: Cloudflare TURN (without it, direct connections only)
//   CF_TURN_API_TOKEN_FILE   path of a file holding its API token; required with CF_TURN_KEY_ID
// The inline LIVEKIT_API_SECRET and CF_TURN_API_TOKEN are refused in every environment, calls on or
// off (an inline value shows in `docker inspect`), and scrubbed from process.env (config.module.ts).
// Errors name variables only, never values, paths or file contents.
import { readSecretFile } from './crypto.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface ApiCallConfig {
  readonly apiKey: string;
  /** HS256 secret of the room tokens; a function so copies and logs never contain it. */
  readonly apiSecret: () => string;
  readonly turn?: { readonly keyId: string; readonly apiToken: () => string };
}

export type CallConfigResult =
  | { readonly ok: true; readonly value: ApiCallConfig | undefined }
  | { readonly ok: false; readonly missing: string[]; readonly invalid: string[] };

/** Refused everywhere and scrubbed from process.env. */
export const CALL_INLINE_SECRETS = ['LIVEKIT_API_SECRET', 'CF_TURN_API_TOKEN'] as const;

const MIN_API_SECRET_LENGTH = 32;
/** The key id goes into the path of a Cloudflare URL (call-media.ts). */
const TURN_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function parseCallConfig(
  env: Env,
  readFile: (path: string) => string | undefined = readSecretFile,
): CallConfigResult {
  const text = (name: string) => env[name]?.trim() || undefined;
  const missing: string[] = [];
  const invalid: string[] = CALL_INLINE_SECRETS.filter((name) => text(name) !== undefined);
  const secret = (name: string, minLength: number) => {
    const file = text(name);
    if (file === undefined) {
      missing.push(name);
      return undefined;
    }
    const value = readFile(file)?.trim();
    if (value === undefined || value.length < minLength) {
      invalid.push(name);
      return undefined;
    }
    return value;
  };

  const apiKey = text('LIVEKIT_API_KEY');
  if (apiKey === undefined) {
    return invalid.length === 0 ? { ok: true, value: undefined } : { ok: false, missing, invalid };
  }
  const apiSecret = secret('LIVEKIT_API_SECRET_FILE', MIN_API_SECRET_LENGTH);
  const keyId = text('CF_TURN_KEY_ID');
  if (keyId !== undefined && !TURN_KEY_ID_PATTERN.test(keyId)) invalid.push('CF_TURN_KEY_ID');
  const apiToken = keyId === undefined ? undefined : secret('CF_TURN_API_TOKEN_FILE', 1);
  if (apiSecret === undefined || missing.length > 0 || invalid.length > 0) {
    return { ok: false, missing, invalid };
  }
  const turn =
    keyId === undefined || apiToken === undefined
      ? {}
      : { turn: Object.freeze({ keyId, apiToken: () => apiToken }) };
  return { ok: true, value: Object.freeze({ apiKey, apiSecret: () => apiSecret, ...turn }) };
}
