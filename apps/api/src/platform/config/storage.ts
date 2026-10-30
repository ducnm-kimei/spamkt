// Object storage (S3-compatible) settings for branding uploads (S1-12e). Optional: when none of the
// variables is set the api starts without storage and branding endpoints answer a stable 503
// (platform/storage). Parsed for APP_ROLE=api only; the worker never needs it.
//
// Variables (trimmed; empty = unset). Any of the first five set means all five are required:
//   STORAGE_ENDPOINT                 http(s) URL the api itself uses to reach the store (dev:
//                                    http://minio:9000); origin only, no credentials, path or query
//   STORAGE_PUBLIC_ENDPOINT          origin browsers reach the store at; it is the host baked into
//                                    presigned POST and read URLs (dev: http://127.0.0.1:<S3_HOST_PORT>).
//                                    Production requires https
//   STORAGE_BUCKET                   private bucket name (S3 naming rules)
//   STORAGE_ACCESS_KEY_ID            access key id
//   STORAGE_SECRET_ACCESS_KEY_FILE   file holding the secret key (Compose/Docker secret); the only
//                                    source in production. STORAGE_SECRET_ACCESS_KEY (inline) is
//                                    accepted in development and test only
//   STORAGE_REGION                   signing region, default us-east-1 (what MinIO expects)
// Errors name variables only, never values; the secret is a function so copies, JSON and logs never
// contain it. Nothing here opens a connection: the S3 clients are created lazily on first use.
import type { LogConfigReason } from '@spamkt/logger';
import { readSecretFile } from './crypto.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface ApiStorageConfig {
  readonly endpoint: string;
  readonly publicEndpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  /** A function so copies and logs never contain the secret. */
  readonly secretAccessKey: () => string;
}

export type StorageConfigResult =
  | { readonly ok: true; readonly value: ApiStorageConfig | undefined }
  | {
      readonly ok: false;
      readonly missing: string[];
      readonly invalid: string[];
      readonly reasons: Readonly<Record<string, LogConfigReason>>;
    };

export const STORAGE_SECRET_INLINE = 'STORAGE_SECRET_ACCESS_KEY';
const SECRET_FILE = 'STORAGE_SECRET_ACCESS_KEY_FILE';
const REQUIRED = [
  'STORAGE_ENDPOINT',
  'STORAGE_PUBLIC_ENDPOINT',
  'STORAGE_BUCKET',
  'STORAGE_ACCESS_KEY_ID',
];

const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_PATTERN = /^[a-z0-9-]{1,32}$/;
const ACCESS_KEY_PATTERN = /^[A-Za-z0-9_.-]{3,128}$/;

/** The origin of an http(s) URL with no credentials, path, query or fragment; undefined otherwise. */
function parseOrigin(text: string, httpsOnly: boolean): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  const schemeOk = url.protocol === 'https:' || (!httpsOnly && url.protocol === 'http:');
  const bare = url.pathname === '/' && url.search === '' && url.hash === '';
  const noCredentials = url.username === '' && url.password === '';
  return schemeOk && bare && noCredentials && url.hostname !== '' ? url.origin : undefined;
}

function clean(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

export function parseStorageConfig(
  env: Env,
  nodeEnv: 'development' | 'test' | 'production',
  isApi: boolean,
): StorageConfigResult {
  const none: StorageConfigResult = { ok: true, value: undefined };
  if (!isApi) return none;
  const production = nodeEnv === 'production';
  const secretFile = clean(env, SECRET_FILE);
  const inline = clean(env, STORAGE_SECRET_INLINE);
  const names = [...REQUIRED, SECRET_FILE, STORAGE_SECRET_INLINE];
  if (names.every((name) => clean(env, name) === undefined)) return none;

  const missing: string[] = REQUIRED.filter((name) => clean(env, name) === undefined);
  const invalid: string[] = [];
  if (secretFile === undefined && inline === undefined) missing.push(SECRET_FILE);

  const endpoint = clean(env, 'STORAGE_ENDPOINT');
  const publicEndpoint = clean(env, 'STORAGE_PUBLIC_ENDPOINT');
  const bucket = clean(env, 'STORAGE_BUCKET');
  const accessKeyId = clean(env, 'STORAGE_ACCESS_KEY_ID');
  const region = clean(env, 'STORAGE_REGION') ?? 'us-east-1';
  const endpointOrigin = endpoint === undefined ? undefined : parseOrigin(endpoint, false);
  const publicOrigin =
    publicEndpoint === undefined ? undefined : parseOrigin(publicEndpoint, production);
  if (endpoint !== undefined && endpointOrigin === undefined) invalid.push('STORAGE_ENDPOINT');
  if (publicEndpoint !== undefined && publicOrigin === undefined) {
    invalid.push('STORAGE_PUBLIC_ENDPOINT');
  }
  if (bucket !== undefined && !BUCKET_PATTERN.test(bucket)) invalid.push('STORAGE_BUCKET');
  if (accessKeyId !== undefined && !ACCESS_KEY_PATTERN.test(accessKeyId)) {
    invalid.push('STORAGE_ACCESS_KEY_ID');
  }
  if (!REGION_PATTERN.test(region)) invalid.push('STORAGE_REGION');

  const reasons: Record<string, LogConfigReason> = {};
  let secret: string | undefined;
  if (inline !== undefined && (production || secretFile !== undefined)) {
    invalid.push(STORAGE_SECRET_INLINE); // inline shows in `docker inspect`; never beside a file
  } else if (secretFile !== undefined) {
    secret = readSecretFile(secretFile, 1024)?.trim();
    if (secret === undefined || secret === '') {
      secret = undefined;
      invalid.push(SECRET_FILE);
      reasons[SECRET_FILE] = 'unreadable: missing or not a regular file';
    }
  } else {
    secret = inline;
  }
  if (secret !== undefined && !/^[\x21-\x7e]{8,128}$/.test(secret)) {
    secret = undefined;
    invalid.push(secretFile === undefined ? STORAGE_SECRET_INLINE : SECRET_FILE);
  }

  if (
    missing.length > 0 ||
    invalid.length > 0 ||
    endpointOrigin === undefined ||
    publicOrigin === undefined ||
    bucket === undefined ||
    accessKeyId === undefined ||
    secret === undefined
  ) {
    return { ok: false, missing, invalid, reasons };
  }
  const key = secret;
  return {
    ok: true,
    value: Object.freeze({
      endpoint: endpointOrigin,
      publicEndpoint: publicOrigin,
      bucket,
      region,
      accessKeyId,
      secretAccessKey: () => key,
    }),
  };
}
