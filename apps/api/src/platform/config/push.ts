// Development-only Web Push (VAPID) configuration for the S0-11 push check (architecture.md, push;
// CLAUDE.md invariant 7). Optional: when none of the variables is set the API starts without push.
//
// Variables, read ONLY when NODE_ENV=development. Every PUSH_VAPID_* value is trimmed and empty or
// blank = unset (the key file's content is trimmed too; a blank file is a malformed key):
//   PUSH_VAPID_PUBLIC_KEY        base64url (no padding) of the uncompressed P-256 public point
//                                (65 bytes, first byte 0x04): the applicationServerKey browsers use
//   PUSH_VAPID_SUBJECT           contact of the sender: `mailto:<address>` or an `https://` URL
//                                without credentials, on a public DNS name (no localhost, IP
//                                literal, example.com/.net/.org or reserved/private suffix such as
//                                .local, .test, .example, .internal: push services reject those).
//                                An internationalised domain is accepted and stored in punycode.
//   PUSH_VAPID_PRIVATE_KEY_FILE  path of a file holding the base64url 32-byte private key (Compose
//                                secret of compose.push.yaml, from PUSH_VAPID_PRIVATE_KEY_HOST_FILE);
//                                the ONLY source of the private key
// All three or none: a partial set lists the missing names. The private key must belong to the
// public key (a mismatch would make every push fail with 403 at the provider).
// PUSH_VAPID_PRIVATE_KEY (inline) is refused in every environment: an inline value shows in
// `docker inspect` and /proc/<pid>/environ. It is also scrubbed from process.env (config.module.ts).
// Production, test and unset NODE_ENV ignore the PUSH_VAPID_* variables: push stays undefined, the
// file is never opened and nothing is required. Errors name variables and a fixed reason only,
// never values, file contents or fs errors; the private key is a function so copies, JSON and logs never contain it.
// It is not wiped from memory: it lives as a JS string for the process lifetime (as in crypto.ts).
import { createECDH } from 'node:crypto';
import { domainToASCII } from 'node:url';
import type { LogConfigReason } from '@spamkt/logger';
import { readSecretFile } from './crypto.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface ApiPushConfig {
  /** base64url VAPID public key, safe to hand to browsers. */
  readonly publicKey: string;
  /** `mailto:` or `https:` contact sent to push services in the VAPID JWT. */
  readonly subject: string;
  /** base64url VAPID private key; a function so copies and logs never contain it. */
  readonly privateKey: () => string;
}

export type PushConfigResult =
  | { readonly ok: true; readonly value: ApiPushConfig | undefined }
  | {
      readonly ok: false;
      readonly missing: string[];
      readonly invalid: string[];
      readonly reasons: Readonly<Record<string, LogConfigReason>>;
    };

export const PUSH_PUBLIC_KEY = 'PUSH_VAPID_PUBLIC_KEY';
export const PUSH_SUBJECT = 'PUSH_VAPID_SUBJECT';
export const PUSH_PRIVATE_KEY_FILE = 'PUSH_VAPID_PRIVATE_KEY_FILE';
/** Refused everywhere and scrubbed from process.env. */
export const PUSH_PRIVATE_KEY_INLINE = 'PUSH_VAPID_PRIVATE_KEY';

const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{87}$/; // 65 bytes, unpadded base64url
const PRIVATE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, unpadded base64url

/** Decodes canonical unpadded base64url of exactly `bytes` bytes; undefined otherwise. */
function decodeBase64Url(text: string, pattern: RegExp, bytes: number): Buffer | undefined {
  if (!pattern.test(text)) return undefined;
  const decoded = Buffer.from(text, 'base64url');
  // Node ignores non-zero padding bits; refuse such aliases.
  return decoded.length === bytes && decoded.toString('base64url') === text ? decoded : undefined;
}

/** A public DNS name: dotted labels ending in an alphabetic (or punycode) TLD, so no IP literal. */
const PUBLIC_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/;
/** Special-use and private suffixes (RFC 2606, 6761, 6762, 8375; .internal, .lan, .localdomain). */
const RESERVED_HOST_PATTERN =
  /(?:^|\.)(?:localhost|local|localdomain|internal|test|example(?:\.(?:com|net|org))?|invalid|lan|home\.arpa)$/;
const NOT_A_SUBJECT = 'must be mailto:<address> or an https:// URL';

/**
 * The normalised subject (host in lowercase punycode), or the reason `text` is not acceptable. Push
 * services (Apple in particular) reject a `sub` naming localhost, a local name or an IP address,
 * and the subject is sent to every push service, so it must not carry credentials. Reasons never
 * include the value.
 */
function parseSubject(text: string): { subject: string } | { problem: LogConfigReason } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { problem: NOT_A_SUBJECT };
  }
  let host: string;
  let subject: string;
  if (url.protocol === 'https:') {
    if (url.username !== '' || url.password !== '')
      return { problem: 'must not contain credentials' };
    host = url.hostname; // lowercase punycode; IPv4 forms normalised to dotted decimal, IPv6 in []
    subject = url.href;
  } else if (url.protocol === 'mailto:') {
    // From the text, not url.pathname: the URL parser percent-encodes a Unicode domain.
    const match = /^mailto:([^\s@]+)@([^\s@?#/%]+)$/i.exec(text); // no query, path or escapes
    if (match === null) return { problem: NOT_A_SUBJECT };
    host = domainToASCII(match[2] ?? ''); // lowercase punycode; '' when not a valid domain
    subject = `mailto:${match[1] ?? ''}@${host}`;
  } else {
    return { problem: NOT_A_SUBJECT };
  }
  if (!PUBLIC_HOST_PATTERN.test(host) || RESERVED_HOST_PATTERN.test(host)) {
    return {
      problem: 'must name a public host, not localhost, a reserved or local name or an IP address',
    };
  }
  return { subject };
}

/** A trimmed PUSH_VAPID_* value; undefined when unset, empty or blank (one rule for every one). */
const trimmed = (value: string | undefined) => value?.trim() || undefined;

/** The public key derived from `privateKey`, or undefined when it is not a valid P-256 scalar. */
function publicKeyOf(privateKey: Buffer): Buffer | undefined {
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(privateKey);
    return ecdh.getPublicKey();
  } catch {
    return undefined;
  }
}

/**
 * Parses the push variables of an already normalised environment (empty values removed). Outside
 * development it returns `undefined` without reading anything (`readFile` is never called).
 */
export function parsePushConfig(
  env: Env,
  development: boolean,
  readFile: (path: string) => string | undefined = readSecretFile,
): PushConfigResult {
  const missing: string[] = [];
  const invalid: string[] = [];
  const reasons: Record<string, LogConfigReason> = {};
  if (trimmed(env[PUSH_PRIVATE_KEY_INLINE]) !== undefined) {
    invalid.push(PUSH_PRIVATE_KEY_INLINE);
    reasons[PUSH_PRIVATE_KEY_INLINE] = 'only PUSH_VAPID_PRIVATE_KEY_FILE is accepted';
  }
  const publicText = trimmed(env[PUSH_PUBLIC_KEY]);
  const subjectText = trimmed(env[PUSH_SUBJECT]);
  const file = trimmed(env[PUSH_PRIVATE_KEY_FILE]);
  const anySet = [publicText, subjectText, file].some((value) => value !== undefined);
  if (!development || !anySet) {
    return invalid.length === 0
      ? { ok: true, value: undefined }
      : { ok: false, missing, invalid, reasons };
  }

  let publicKey: Buffer | undefined;
  if (publicText === undefined) missing.push(PUSH_PUBLIC_KEY);
  else {
    publicKey = decodeBase64Url(publicText, PUBLIC_KEY_PATTERN, 65);
    if (publicKey === undefined || publicKey[0] !== 0x04) invalid.push(PUSH_PUBLIC_KEY);
  }
  let subject: string | undefined;
  if (subjectText === undefined) missing.push(PUSH_SUBJECT);
  else {
    const parsed = parseSubject(subjectText);
    if ('problem' in parsed) {
      invalid.push(PUSH_SUBJECT);
      reasons[PUSH_SUBJECT] = parsed.problem;
    } else subject = parsed.subject;
  }

  let privateText: string | undefined;
  if (file === undefined) {
    missing.push(PUSH_PRIVATE_KEY_FILE);
    reasons[PUSH_PRIVATE_KEY_FILE] =
      'set PUSH_VAPID_PRIVATE_KEY_HOST_FILE in .env and enable compose.push.yaml';
  } else {
    privateText = readFile(file)?.trim(); // blank content is a malformed key, not a missing file
    const privateKey =
      privateText === undefined ? undefined : decodeBase64Url(privateText, PRIVATE_KEY_PATTERN, 32);
    const derived = privateKey === undefined ? undefined : publicKeyOf(privateKey);
    if (derived === undefined) {
      invalid.push(PUSH_PRIVATE_KEY_FILE);
      reasons[PUSH_PRIVATE_KEY_FILE] =
        privateText === undefined
          ? 'unreadable: missing, not a regular file or too large'
          : privateKey === undefined
            ? 'not a 32-byte base64url key'
            : 'not a P-256 private key';
    } else if (
      publicKey !== undefined &&
      !invalid.includes(PUSH_PUBLIC_KEY) &&
      !derived.equals(publicKey)
    ) {
      invalid.push(PUSH_PRIVATE_KEY_FILE);
      reasons[PUSH_PRIVATE_KEY_FILE] = 'does not match PUSH_VAPID_PUBLIC_KEY';
    }
  }

  // No missing name means all three values are set; the checks below only narrow their types.
  if (
    invalid.length === 0 &&
    publicText !== undefined &&
    subject !== undefined &&
    privateText !== undefined
  ) {
    const material = privateText;
    return {
      ok: true,
      value: Object.freeze({ publicKey: publicText, subject, privateKey: () => material }),
    };
  }
  return { ok: false, missing, invalid, reasons };
}
