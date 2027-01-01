// Runtime configuration of the API: validation (loadApiConfig) and its Nest provider (API_CONFIG).
// platform/config is the only place in apps/api/src that reads process.env (definition-of-done §2,
// enforced by ESLint): processEnv() here, and the defaults of the database.ts parsers kept for the
// migration tooling. Everything else receives an ApiConfig or an explicit Env, so tests never
// mutate the global environment. The configuration is validated once, before Nest starts.
//
// Variables: NODE_ENV (development | test | production; unset or empty = production; an invalid
// value is reported with every other error, the rest judged by the production rules), DB_HOST,
// DB_PORT (default 5432), DB_NAME, DB_USER (default and only value spa_app), DB_PASSWORD (never a
// default), DB_POOL_MAX (size of withTenant's pool, 1-100, default 10). The DB defaults live in
// database.ts (APP_DATABASE_DEFAULTS), so the pool and this validation can never disagree. Only an explicit NODE_ENV=development|test adds DB_HOST=postgres and DB_NAME=spamkt, so
// a deployment that forgets NODE_ENV never points at the dev database. The HTTP port is not
// configurable: the topology fixes it (Caddy upstream, healthcheck, EXPOSE 3000). Errors name the
// variables, never their values. Migrator credentials are never part of the runtime configuration.
// Master-key variables (CRYPTO_MASTER_KEY, CRYPTO_MASTER_KEY_FILE, CRYPTO_MASTER_KEY_VERSION) are
// parsed by crypto.ts and validated here with the rest, so one error lists every bad variable.
// When the environment is the real process.env, CRYPTO_MASTER_KEY is removed from it on every load,
// successful or not (even an invalid NODE_ENV), so children spawned later with the default env and
// in-process dumps (error reporters, diagnostics) never see it. It does not change
// /proc/<pid>/environ or `docker inspect`, which is why production accepts only
// CRYPTO_MASTER_KEY_FILE (crypto.ts). main() loads the configuration exactly once and passes the
// ApiConfig down; loading process.env a second time in the same process is unsupported (a dev/test
// process would then fall back to the dev key, and production never had an inline key to lose).
// LOG_LEVEL: fatal | error | warn | info | debug | trace | silent (any case; default info).
// APP_ROLE: api (default: the HTTP server) | worker (no HTTP port: the outbox relay and the registered
// BullMQ processors, S0-08c). A worker also needs the spa_relay settings (DB_RELAY_USER,
// DB_RELAY_PASSWORD, and DB_HOST/DB_PORT/DB_NAME set explicitly: the relay pool reads the raw
// environment, without the defaults below), validated here with the rest; only the Compose worker
// and tools receive the relay credentials.
// REDIS_HOST (dev/test default redis; required in production), REDIS_PORT (default 6379), REDIS_DB
// (logical database 0-15, default 0; the Compose test tools use 1, apart from the dev stack's 0),
// REDIS_USERNAME (optional ACL user; needs REDIS_PASSWORD), REDIS_PASSWORD (optional; kept as a
// function like DB_PASSWORD), REDIS_TLS (true | false, default false; true verifies the server
// certificate against REDIS_HOST, its name or IP address), REDIS_TLS_CA_FILE (optional, needs
// REDIS_TLS=true: path of a PEM file, at most 1 MiB, of the CA certificate(s) to trust instead of
// the system ones; read once like the *_FILE secrets and refused unless every block parses): the
// readiness probe now, BullMQ (S0-08) later.
// DEPLOYMENT_MODE: multi_tenant (default: the tenant comes from the request Host, S0-09) |
// single_tenant (a dedicated installation: every request belongs to SINGLE_TENANT_ID, a UUID that is
// required then and refused otherwise; no Host lookup ever happens). Whether that tenant exists is
// checked at startup by platform/tenant, not here (no database access during validation).
// PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_SUBJECT, PUSH_VAPID_PRIVATE_KEY_FILE: optional, development
// only, parsed by push.ts (production and test never read them); PUSH_VAPID_PRIVATE_KEY (inline) is
// refused everywhere and scrubbed like CRYPTO_MASTER_KEY.
// TRUST_PROXY: unset (default; also `false`) = no proxy is trusted: req.protocol is the scheme of
// the connection itself and X-Forwarded-* are ignored. Otherwise a comma-separated list of the
// reverse proxies' addresses (Express 'trust proxy'): loopback | linklocal | uniquelocal, an IP or a
// CIDR range. Then X-Forwarded-Proto from such an address gives req.protocol (Caddy terminating TLS:
// the same-origin check compares the browser's https Origin with it). `true`, hop counts and /0
// ranges are refused: they would trust a client's own X-Forwarded-* header.
// PLATFORM_HOST (Super Admin surface, S1-03; dev/test default admin.spa.localhost) and
// TENANT_ROOT_DOMAIN (parent of the tenants' <slug> subdomains; dev/test default spa.localhost):
// read for APP_ROLE=api only (the worker serves no HTTP: absent from its config, never required);
// required there in production, where the owner chose admin.spa-co.shop and spa-co.shop (Q-03), never
// hardcoded. Each must already be a canonical hostname (schema.isCanonicalHostname, the form
// normalizeHost gives a Host header and tenant_domains stores): lower-case, no scheme, port, path or
// trailing dot, no IP literal. They must differ. Custom tenant domains (tenant_domains) need not lie
// under TENANT_ROOT_DOMAIN.
// AUTH_* (S1-07): parsed by auth.ts for APP_ROLE=api only (absent from the worker's config, never
// required there); AUTH_JWT_SECRET_FILE is required in production, AUTH_JWT_SECRET (inline) refused
// everywhere and scrubbed like CRYPTO_MASTER_KEY.
// STORAGE_* (S1-12e): optional S3-compatible store for branding and media, parsed for api and worker;
// all required once any is set; STORAGE_SECRET_ACCESS_KEY (inline) is dev/test only, scrubbed.
// PLATFORM_JWT_SECRET_FILE, PLATFORM_TOTP_KEY_* (S1-15f, Super Admin): parsed by platform-auth.ts
// for APP_ROLE=api only, each key distinct from every tenant key; the inline PLATFORM_JWT_SECRET and
// PLATFORM_TOTP_KEY are refused everywhere and scrubbed like CRYPTO_MASTER_KEY.
// LIVEKIT_API_KEY, LIVEKIT_API_SECRET_FILE, CF_TURN_KEY_ID, CF_TURN_API_TOKEN_FILE (S36-02): optional
// in-app calls, parsed by calls.ts; the inline LIVEKIT_API_SECRET and CF_TURN_API_TOKEN are refused
// everywhere and scrubbed like CRYPTO_MASTER_KEY.
import { loadChannelConfig, type ApiChannelConfig } from './channel.js';
import { loadPushDeliveryConfig, type ApiPushDeliveryConfig } from './push-delivery.js';
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { type DynamicModule, Global, Inject, Module } from '@nestjs/common';
import { LOG_LEVELS, type LogConfigReason, type LogLevel } from '@spamkt/logger';
import { tenantIdSchema } from '@spamkt/shared';
import { isCanonicalHostname } from '../../db/schema/index.js';
import { type ApiAuthConfig, AUTH_JWT_SECRET_INLINE, parseAuthConfig } from './auth.js';
import { type ApiCallConfig, CALL_INLINE_SECRETS, parseCallConfig } from './calls.js';
import { type ApiCryptoConfig, parseCryptoConfig, readBoundedFile } from './crypto.js';
import {
  type ApiPlatformAuthConfig,
  parsePlatformAuthConfig,
  PLATFORM_INLINE_SECRETS,
} from './platform-auth.js';
import { type ApiPushConfig, parsePushConfig, PUSH_PRIVATE_KEY_INLINE } from './push.js';
import { type ApiStorageConfig, parseStorageConfig, STORAGE_SECRET_INLINE } from './storage.js';
import { z } from 'zod';
import {
  APP_DATABASE_DEFAULTS,
  DatabaseConfigError,
  loadAppDatabaseConfig,
  loadPlatformDatabaseConfig,
  loadRelayDatabaseConfig,
  type PlatformDatabaseConfig,
  portSchema,
  required,
} from './database.js';

export type { ApiChannelConfig } from './channel.js';
export type { ApiAuthConfig } from './auth.js';
export type { ApiPlatformAuthConfig } from './platform-auth.js';
export type { ApiCryptoConfig } from './crypto.js';
export type { ApiPushConfig } from './push.js';
export type { ApiCallConfig } from './calls.js';
export type { ApiPushDeliveryConfig } from './push-delivery.js';
export type { ApiStorageConfig } from './storage.js';

export type Env = Readonly<Record<string, string | undefined>>;
export const NODE_ENVS = ['development', 'test', 'production'] as const;
export type NodeEnv = (typeof NODE_ENVS)[number];
export const APP_ROLES = ['api', 'worker'] as const;
/** What this process runs: the HTTP API, or the background worker (relay + job processors). */
export type AppRole = (typeof APP_ROLES)[number];

export const DEPLOYMENT_MODES = ['multi_tenant', 'single_tenant'] as const;
/** How requests find their tenant: by Host, or always the one configured tenant. */
export type ApiTenancyConfig =
  { readonly mode: 'multi_tenant' } | { readonly mode: 'single_tenant'; readonly tenantId: string };
/** True when the tenant comes from the request Host (the Host lookup pool is in use): the one test
 * of the mode, shared by tenant resolution and readiness. */
export const routesByHost = (
  tenancy: ApiTenancyConfig,
): tenancy is { readonly mode: 'multi_tenant' } => tenancy.mode === 'multi_tenant';

export interface ApiDatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  /** Size of withTenant's pool (DB_POOL_MAX); not a pg.Client option. */
  readonly poolMax: number;
  /**
   * A function, as pg accepts (`new pg.Client(config.database)`): copies, spreads, JSON.stringify,
   * util.inspect and pino never contain the secret itself.
   */
  readonly password: () => string;
}

export interface ApiRedisConfig {
  readonly host: string;
  readonly port: number;
  /** Logical database (SELECT); absent means 0. */
  readonly db?: number;
  /** ACL user for AUTH (Redis 6+); the default user when unset. Never set without a password. */
  readonly username?: string;
  /** AUTH password, if Redis requires one; a function so copies and logs never contain it. */
  readonly password?: () => string;
  /** TLS with certificate verification against the host (system CAs, or REDIS_TLS_CA_FILE's);
   * absent means plain TCP. */
  readonly tls?: { readonly ca?: string };
}

const bookingWindow = z.strictObject({
  max: z.number().int().min(1).max(1000000),
  windowSeconds: z.number().int().min(1).max(86400),
});
const bookingBucket = z.strictObject({ ip: bookingWindow, token: bookingWindow });
const bookingLimits = z.strictObject({
  read: bookingBucket.optional(),
  hold: bookingBucket.optional(),
  request: bookingBucket.optional(),
  confirm: bookingBucket.optional(),
});
export type BookingPublicRateLimits = Record<
  'read' | 'hold' | 'request' | 'confirm',
  z.infer<typeof bookingBucket>
>;
const DEFAULT_BOOKING_LIMITS: BookingPublicRateLimits = {
  read: { ip: { max: 60, windowSeconds: 60 }, token: { max: 120, windowSeconds: 3600 } },
  hold: { ip: { max: 40, windowSeconds: 3600 }, token: { max: 20, windowSeconds: 3600 } },
  request: { ip: { max: 20, windowSeconds: 3600 }, token: { max: 5, windowSeconds: 3600 } },
  confirm: { ip: { max: 20, windowSeconds: 3600 }, token: { max: 10, windowSeconds: 3600 } },
};
function parseBookingLimits(raw: string | undefined): BookingPublicRateLimits {
  try {
    return Object.freeze({
      ...DEFAULT_BOOKING_LIMITS,
      ...bookingLimits.parse(raw === undefined ? {} : JSON.parse(raw)),
    });
  } catch {
    throw new ConfigError([], ['BOOKING_PUBLIC_RATE_LIMITS']);
  }
}

const portalLimits = z.strictObject({ ip: bookingWindow });
export type PortalPublicRateLimits = z.infer<typeof portalLimits>;
function parsePortalLimits(raw: string | undefined): PortalPublicRateLimits {
  try {
    return Object.freeze(
      portalLimits.parse(
        raw === undefined ? { ip: { max: 120, windowSeconds: 60 } } : JSON.parse(raw),
      ),
    );
  } catch {
    throw new ConfigError([], ['PORTAL_PUBLIC_RATE_LIMITS']);
  }
}

function parseBrandLimits(raw: string | undefined): PortalPublicRateLimits {
  try {
    return Object.freeze(
      portalLimits.parse(
        raw === undefined ? { ip: { max: 300, windowSeconds: 60 } } : JSON.parse(raw),
      ),
    );
  } catch {
    throw new ConfigError([], ['BRAND_PUBLIC_RATE_LIMITS']);
  }
}

export interface ApiConfig {
  readonly portalPublicRateLimits?: PortalPublicRateLimits;
  readonly brandPublicRateLimits?: PortalPublicRateLimits;
  readonly bookingPublicRateLimits?: BookingPublicRateLimits;
  readonly channel: ApiChannelConfig;
  readonly nodeEnv: NodeEnv;
  readonly role: AppRole;
  /** Minimum level of the API logs. */
  readonly logLevel: LogLevel;
  /** spa_app connection settings (RLS applies); never the migrator's. */
  readonly database: ApiDatabaseConfig;
  /** spa_platform's (S1-03), at database's location: set by withPlatformDatabase for the api only. */
  readonly platformDatabase?: PlatformDatabaseConfig;
  /** Master key for envelope encryption; read it through platform/crypto's KeyProvider. */
  readonly crypto: ApiCryptoConfig;
  readonly redis: ApiRedisConfig;
  readonly tenancy: ApiTenancyConfig;
  /** Development-only VAPID settings; undefined when unset and always outside development. */
  readonly push?: ApiPushConfig;
  /** In-app calls (S36-02); undefined when unset: the call endpoints answer 503. */
  readonly calls?: ApiCallConfig;
  /** S3-15c: business push kill switch and storm limits (PUSH_*, push-delivery.ts); every role. */
  readonly pushDelivery: ApiPushDeliveryConfig;
  /** Addresses of trusted reverse proxies (Express 'trust proxy'); absent: none is trusted. */
  readonly trustProxy?: readonly string[];
  /** Canonical hostname of the Super Admin surface (PLATFORM_HOST): no tenant lives there. Set
   * for APP_ROLE=api only; absent, no host is the platform's (platform routes are 404 everywhere). */
  readonly platformHost?: string;
  /** Canonical parent domain of the tenants' subdomains (TENANT_ROOT_DOMAIN); api only. */
  readonly tenantRootDomain?: string;
  /** Tenant authentication settings (AUTH_*, auth.ts); set for APP_ROLE=api only. */
  readonly auth?: ApiAuthConfig;
  /** Super Admin authentication settings (PLATFORM_*, platform-auth.ts); APP_ROLE=api only. */
  readonly platformAuth?: ApiPlatformAuthConfig;
  /** Branding object storage (STORAGE_*, storage.ts); optional, api only; absent = branding off. */
  readonly storage?: ApiStorageConfig;
}

/** Express' named ranges ('trust proxy' accepts them by name). */
const PROXY_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

/** One TRUST_PROXY entry: a named range, an IP, or an IP/prefix with a prefix of at least 1. */
function isProxyAddress(entry: string): boolean {
  if (PROXY_RANGES.has(entry)) return true;
  const [ip = '', prefix, ...rest] = entry.split('/');
  const family = isIP(ip);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return (
    /^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= (family === 4 ? 32 : 128)
  );
}

/** TRUST_PROXY: `false` is none (undefined); otherwise 1-16 valid proxy addresses. */
export const trustProxySchema = z
  .string()
  .trim()
  .transform((raw) => (raw === 'false' ? undefined : raw.split(',').map((e) => e.trim())))
  .pipe(z.array(z.string().refine(isProxyAddress)).min(1).max(16).optional());

/** The process environment. Code outside platform/config takes an Env or ApiConfig instead. */
export function processEnv(): Env {
  return process.env;
}

/** Non-secret defaults for every environment. */
const DEFAULTS: Env = {
  APP_ROLE: 'api',
  DEPLOYMENT_MODE: 'multi_tenant',
  ...APP_DATABASE_DEFAULTS,
  LOG_LEVEL: 'info',
  REDIS_PORT: '6379',
  REDIS_TLS: 'false',
};
/** Where the dependencies live in the dev stack: only for an explicit NODE_ENV=development or test. */
const DEV_DEFAULTS: Env = {
  DB_HOST: 'postgres',
  DB_NAME: 'spamkt',
  REDIS_HOST: 'redis',
  PLATFORM_HOST: 'admin.spa.localhost',
  TENANT_ROOT_DOMAIN: 'spa.localhost',
};
/** A hostname setting: already canonical once trimmed (no normalization hides a typo). */
export const hostnameSchema = z.string().trim().refine(isCanonicalHostname);
// Field rules only: the cross-field rules are checked by hand in parseApiConfig, because zod skips
// object refinements once a field has failed (one error must still list every bad variable).
const redisSchema = z.object({
  REDIS_HOST: required,
  REDIS_PORT: portSchema,
  REDIS_DB: z
    .string()
    .regex(/^\d{1,2}$/)
    .transform(Number)
    .pipe(z.number().int().max(15))
    .optional(),
  REDIS_USERNAME: required.optional(),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_TLS: z.enum(['true', 'false']),
  REDIS_TLS_CA_FILE: required.optional(),
});
/** Upper bound of REDIS_TLS_CA_FILE: a CA bundle. */
const MAX_REDIS_CA_BYTES = 1024 * 1024;
const PEM_CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** True when `text` holds at least one PEM certificate block and every block is a certificate
 * that parses (what Node's TLS would load as `ca`). */
function isCertificateBundle(text: string): boolean {
  const blocks = text.match(PEM_CERTIFICATE_BLOCK) ?? [];
  return (
    blocks.length > 0 &&
    blocks.every((block) => {
      try {
        new X509Certificate(block);
        return true;
      } catch {
        return false; // the message may quote the contents
      }
    })
  );
}

/** Reads REDIS_TLS_CA_FILE once, like the *_FILE secrets: the PEM text, or a fixed reason. */
function readRedisCa(path: string): { ca: string } | { reason: LogConfigReason } {
  const read = readBoundedFile(path, MAX_REDIS_CA_BYTES);
  if (!read.ok) {
    return {
      reason:
        read.failure === 'too-large'
          ? 'larger than 1 MiB'
          : 'unreadable: missing or not a regular file',
    };
  }
  return isCertificateBundle(read.text)
    ? { ca: read.text }
    : { reason: 'not a PEM file of valid certificates' };
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';

  constructor(
    /** Variables that are missing (unset or empty). */
    readonly missing: readonly string[],
    /** Variables that are set but invalid. Their values are deliberately not reported. */
    readonly invalid: readonly string[],
    /** Why some variables are missing or refused (fixed text, never values): shown after the name
     * and logged as the declared `reasons` field. */
    readonly reasons: Readonly<Record<string, LogConfigReason>> = {},
  ) {
    const named = (name: string) => (reasons[name] ? `${name} (${reasons[name]})` : name);
    const parts = [
      missing.length > 0 && `missing ${missing.map(named).join(', ')}`,
      invalid.length > 0 && `invalid ${invalid.map(named).join(', ')}`,
    ].filter(Boolean);
    super(`Invalid API configuration (${parts.join('; ')}); values are not shown`);
  }
}

/** Variables removed from the environment by every load when scrubbing (see the header). */
const SCRUBBED_VARIABLES = [
  'CRYPTO_MASTER_KEY',
  PUSH_PRIVATE_KEY_INLINE,
  STORAGE_SECRET_INLINE,
  AUTH_JWT_SECRET_INLINE,
  ...PLATFORM_INLINE_SECRETS,
  ...CALL_INLINE_SECRETS,
] as const;

export interface LoadApiConfigOptions {
  /**
   * Delete CRYPTO_MASTER_KEY, PUSH_VAPID_PRIVATE_KEY, AUTH_JWT_SECRET and STORAGE_SECRET_ACCESS_KEY from `env` on every path, including failures (see the header for what
   * this does and does not protect). Defaults to true exactly when `env` is the real process.env.
   */
  readonly scrubSecrets?: boolean;
}

/**
 * Validates the whole runtime configuration at once, so a single error lists every bad variable.
 * Call it once per process (main() does): a scrubbed environment cannot be loaded again.
 */
export function loadApiConfig(
  env: Env = processEnv(),
  { scrubSecrets = env === process.env }: LoadApiConfigOptions = {},
): ApiConfig {
  try {
    return parseApiConfig(env);
  } finally {
    if (scrubSecrets) {
      const mutable = env as Record<string, string | undefined>;
      for (const name of SCRUBBED_VARIABLES) delete mutable[name];
    }
  }
}

function parseApiConfig(env: Env): ApiConfig {
  const rawNodeEnv =
    env.NODE_ENV === undefined || env.NODE_ENV === '' ? 'production' : env.NODE_ENV;
  const knownNodeEnv = NODE_ENVS.find((name) => name === rawNodeEnv);
  // An invalid NODE_ENV does not stop validation: it is reported with every other bad variable,
  // which are judged meanwhile by the strictest rules (production: no dev defaults).
  const nodeEnv = knownNodeEnv ?? 'production';
  const missing: string[] = [];
  const invalid: string[] = knownNodeEnv === undefined ? ['NODE_ENV'] : [];

  // An empty value counts as unset, so `DB_PORT=` in a .env falls back to the default (or is missing).
  const effective: Record<string, string | undefined> =
    nodeEnv === 'production' ? { ...DEFAULTS } : { ...DEFAULTS, ...DEV_DEFAULTS };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') effective[key] = value;
  }

  let database: ApiDatabaseConfig | undefined;
  try {
    const { password, ...location } = loadAppDatabaseConfig(effective);
    database = Object.freeze({ ...location, password: () => password });
  } catch (error) {
    if (!(error instanceof DatabaseConfigError)) throw error;
    for (const name of error.variables) {
      (effective[name] === undefined ? missing : invalid).push(name);
    }
  }
  const keyConfig = parseCryptoConfig(effective, nodeEnv === 'production');
  if (!keyConfig.ok) {
    missing.push(...keyConfig.missing);
    invalid.push(...keyConfig.invalid);
  }
  const pushConfig = parsePushConfig(effective, nodeEnv === 'development');
  if (!pushConfig.ok) {
    missing.push(...pushConfig.missing);
    invalid.push(...pushConfig.invalid);
  }
  const callConfig = parseCallConfig(effective);
  if (!callConfig.ok) {
    missing.push(...callConfig.missing);
    invalid.push(...callConfig.invalid);
  }
  const logLevel = LOG_LEVELS.find((level) => level === effective.LOG_LEVEL?.toLowerCase());
  if (logLevel === undefined) invalid.push('LOG_LEVEL');
  const role = APP_ROLES.find((r) => r === effective.APP_ROLE);
  if (role === undefined) invalid.push('APP_ROLE');
  let relayValid = true;
  if (role === 'worker') {
    // The relay pool (db/outbox-relay.ts) loads its settings lazily from the raw environment with
    // this very loader and no defaults: validate exactly that, so a worker that starts can connect.
    try {
      loadRelayDatabaseConfig({ ...env });
    } catch (error) {
      if (!(error instanceof DatabaseConfigError)) throw error;
      relayValid = false;
      for (const name of error.variables) {
        if (missing.includes(name) || invalid.includes(name)) continue; // shared DB_HOST/PORT/NAME
        (env[name] === undefined || env[name] === '' ? missing : invalid).push(name);
      }
    }
  }
  const redis = parseRedisConfig(effective);
  missing.push(...redis.missing);
  invalid.push(...redis.invalid);
  const tenancy = parseTenancy(effective, missing, invalid);
  const trustProxy = trustProxySchema.optional().safeParse(effective.TRUST_PROXY);
  if (!trustProxy.success) invalid.push('TRUST_PROXY');
  // An invalid APP_ROLE is judged as the api (strictest: the hosts are checked too).
  const hosts = role === 'worker' ? {} : parseHosts(effective, missing, invalid);
  // The signing secret must differ from every valid master key, current and retained (copied only
  // when a secret file is compared). An invalid APP_ROLE is judged as the api.
  const keys = keyConfig.ok ? keyConfig.value : undefined;
  const masterKeys = () =>
    keys === undefined
      ? []
      : [
          keys.masterKey(),
          ...keys.historicalMasterKeyVersions.flatMap((v) => keys.historicalMasterKey(v) ?? []),
        ];
  const authConfig = parseAuthConfig(effective, nodeEnv, role !== 'worker', masterKeys);
  if (!authConfig.ok) {
    missing.push(...authConfig.missing);
    invalid.push(...authConfig.invalid);
  }
  const tenantAuth = authConfig.ok ? authConfig.value : undefined;
  const platformAuthConfig = parsePlatformAuthConfig(effective, nodeEnv, role !== 'worker', {
    masterKeys,
    ...(tenantAuth === undefined ? {} : { jwtSecret: tenantAuth.jwtSecret }),
    cookieSecure: tenantAuth?.refreshCookie.secure ?? true,
  });
  if (!platformAuthConfig.ok) {
    missing.push(...platformAuthConfig.missing);
    invalid.push(...platformAuthConfig.invalid);
  }
  const storageConfig = parseStorageConfig(effective, nodeEnv, true);
  const storageMissing =
    role === 'worker' &&
    nodeEnv === 'production' &&
    storageConfig.ok &&
    storageConfig.value === undefined;
  if (storageMissing)
    missing.push(
      'STORAGE_ENDPOINT',
      'STORAGE_PUBLIC_ENDPOINT',
      'STORAGE_BUCKET',
      'STORAGE_ACCESS_KEY_ID',
      'STORAGE_SECRET_ACCESS_KEY_FILE',
    );
  if (!storageConfig.ok) {
    missing.push(...storageConfig.missing);
    invalid.push(...storageConfig.invalid);
  }
  let channel: ApiChannelConfig | undefined;
  let channelError: ConfigError | undefined;
  try {
    channel = loadChannelConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    channelError = error;
    invalid.push(...error.invalid);
  }
  let pushDelivery: ApiPushDeliveryConfig | undefined;
  let pushDeliveryError: ConfigError | undefined;
  try {
    pushDelivery = loadPushDeliveryConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    pushDeliveryError = error;
    invalid.push(...error.invalid);
  }
  if (
    channel === undefined ||
    pushDelivery === undefined ||
    knownNodeEnv === undefined ||
    database === undefined ||
    !storageConfig.ok ||
    storageMissing ||
    !keyConfig.ok ||
    !pushConfig.ok ||
    !callConfig.ok ||
    !authConfig.ok ||
    !platformAuthConfig.ok ||
    logLevel === undefined ||
    role === undefined ||
    !relayValid ||
    redis.value === undefined ||
    tenancy === undefined ||
    !trustProxy.success ||
    hosts === undefined
  ) {
    throw new ConfigError(missing, invalid, {
      ...(keyConfig.ok ? {} : keyConfig.reasons),
      ...(pushConfig.ok ? {} : pushConfig.reasons),
      ...(authConfig.ok ? {} : authConfig.reasons),
      ...(platformAuthConfig.ok ? {} : platformAuthConfig.reasons),
      ...(storageConfig.ok ? {} : storageConfig.reasons),
      ...redis.reasons,
      ...channelError?.reasons,
      ...pushDeliveryError?.reasons,
    });
  }
  const push = pushConfig.value;
  const calls = callConfig.value;
  const auth = authConfig.value;
  const platformAuth = platformAuthConfig.value;
  const storage = storageConfig.value;
  return Object.freeze({
    bookingPublicRateLimits: parseBookingLimits(effective.BOOKING_PUBLIC_RATE_LIMITS),
    portalPublicRateLimits: parsePortalLimits(effective.PORTAL_PUBLIC_RATE_LIMITS),
    brandPublicRateLimits: parseBrandLimits(effective.BRAND_PUBLIC_RATE_LIMITS),
    nodeEnv,
    channel,
    pushDelivery,
    role,
    logLevel,
    database,
    crypto: keyConfig.value,
    redis: redis.value,
    tenancy,
    ...hosts,
    ...(push === undefined ? {} : { push }),
    ...(calls === undefined ? {} : { calls }),
    ...(auth === undefined ? {} : { auth }),
    ...(platformAuth === undefined ? {} : { platformAuth }),
    ...(storage === undefined ? {} : { storage }),
    ...(trustProxy.data === undefined ? {} : { trustProxy: Object.freeze(trustProxy.data) }),
  });
}

/**
 * The api's spa_platform settings (withPlatform / withPlatformTenant, S1-03), validated at startup by
 * main() for APP_ROLE=api only: DB_PLATFORM_USER / DB_PLATFORM_PASSWORD, at config.database's
 * validated location, so spa_platform reaches the same server and database as spa_app. The worker,
 * the seed and OpenAPI generation never call it. Throws ConfigError naming the variables only.
 */
export function withPlatformDatabase(config: ApiConfig, env: Env = processEnv()): ApiConfig {
  try {
    return Object.freeze({
      ...config,
      platformDatabase: loadPlatformDatabaseConfig(config.database, env),
    });
  } catch (error) {
    if (!(error instanceof DatabaseConfigError)) throw error;
    const unset = (name: string) => env[name] === undefined || env[name] === '';
    throw new ConfigError(
      error.variables.filter(unset),
      error.variables.filter((name) => !unset(name)),
    );
  }
}

/** PLATFORM_HOST and TENANT_ROOT_DOMAIN; undefined after recording the bad names. Equal values
 * are refused (PLATFORM_HOST named): the platform surface must never be the tenants' root. */
function parseHosts(
  env: Env,
  missing: string[],
  invalid: string[],
): { platformHost: string; tenantRootDomain: string } | undefined {
  const platform = hostnameSchema.safeParse(env.PLATFORM_HOST);
  const root = hostnameSchema.safeParse(env.TENANT_ROOT_DOMAIN);
  for (const [name, parsed] of [
    ['PLATFORM_HOST', platform],
    ['TENANT_ROOT_DOMAIN', root],
  ] as const) {
    if (!parsed.success) (env[name] === undefined ? missing : invalid).push(name);
  }
  if (!platform.success || !root.success) return undefined;
  if (platform.data === root.data) {
    invalid.push('PLATFORM_HOST');
    return undefined;
  }
  return { platformHost: platform.data, tenantRootDomain: root.data };
}

/** DEPLOYMENT_MODE and SINGLE_TENANT_ID (lower-cased); undefined after recording the bad names.
 * SINGLE_TENANT_ID is judged only against a valid mode: a bad mode alone is reported. */
function parseTenancy(
  env: Env,
  missing: string[],
  invalid: string[],
): ApiTenancyConfig | undefined {
  const mode = DEPLOYMENT_MODES.find((m) => m === env.DEPLOYMENT_MODE);
  const id = env.SINGLE_TENANT_ID;
  // multi_tenant refuses any id (it would be silently unused). tenantIdSchema is withTenant's check.
  const parsed = tenantIdSchema.safeParse(id);
  if (mode === 'multi_tenant' && id === undefined) return Object.freeze({ mode });
  if (mode === 'single_tenant' && parsed.success) {
    return Object.freeze({ mode, tenantId: parsed.data.toLowerCase() });
  }
  if (mode === undefined) invalid.push('DEPLOYMENT_MODE');
  else if (id === undefined) missing.push('SINGLE_TENANT_ID');
  else invalid.push('SINGLE_TENANT_ID');
  return undefined;
}

/** Redis settings alone, for tools that need nothing else (make outbox-replay): production rules
 * whatever NODE_ENV says, so REDIS_HOST is required (no dev default). Throws ConfigError. */
export function loadRedisConfig(env: Env = processEnv()): ApiRedisConfig {
  const set = Object.entries(env).filter(([, value]) => value !== undefined && value !== '');
  const redis = parseRedisConfig({ ...DEFAULTS, ...Object.fromEntries(set) });
  if (redis.value === undefined) throw new ConfigError(redis.missing, redis.invalid, redis.reasons);
  return redis.value;
}

function parseRedisConfig(effective: Env) {
  const missing: string[] = [];
  const invalid: string[] = [];
  // The same zod rules as DB_HOST/DB_PORT (digits-only port, trimmed non-blank host).
  const redisParsed = redisSchema.safeParse(effective);
  const badRedis = new Set(
    redisParsed.success ? [] : redisParsed.error.issues.map((issue) => String(issue.path[0])),
  );
  // AUTH with a user but no password is not something ioredis sends: refuse the half setting.
  if (effective.REDIS_USERNAME !== undefined && effective.REDIS_PASSWORD === undefined) {
    badRedis.add('REDIS_USERNAME');
  }
  // A CA file without TLS would be silently unused: refuse it.
  if (effective.REDIS_TLS_CA_FILE !== undefined && effective.REDIS_TLS !== 'true') {
    badRedis.add('REDIS_TLS_CA_FILE');
  }
  const caFile = redisSchema.shape.REDIS_TLS_CA_FILE.safeParse(effective.REDIS_TLS_CA_FILE).data;
  const redisCa = caFile === undefined ? undefined : readRedisCa(caFile);
  if (redisCa !== undefined && 'reason' in redisCa) badRedis.add('REDIS_TLS_CA_FILE');
  for (const name of badRedis) (effective[name] === undefined ? missing : invalid).push(name);
  const reasons: Record<string, LogConfigReason> =
    redisCa !== undefined && 'reason' in redisCa ? { REDIS_TLS_CA_FILE: redisCa.reason } : {};
  if (!redisParsed.success || badRedis.size > 0)
    return { missing, invalid, reasons, value: undefined };
  const {
    REDIS_HOST: host,
    REDIS_PORT: port,
    REDIS_DB: db,
    REDIS_USERNAME: username,
  } = redisParsed.data;
  const redisPassword = effective.REDIS_PASSWORD; // verbatim, like DB_PASSWORD
  const value: ApiRedisConfig = Object.freeze({
    host,
    port,
    ...(db ? { db } : {}),
    ...(username === undefined ? {} : { username }),
    ...(redisPassword === undefined ? {} : { password: () => redisPassword }),
    ...(redisParsed.data.REDIS_TLS === 'true'
      ? {
          tls: Object.freeze(
            redisCa === undefined || 'reason' in redisCa ? {} : { ca: redisCa.ca },
          ),
        }
      : {}),
  });
  return { missing, invalid, reasons, value };
}

/** The connection fields shared by ioredis and BullMQ options. */
export interface RedisConnectionOptions {
  host: string;
  port: number;
  db?: number;
  username?: string;
  password?: string;
  tls?: { servername?: string; ca?: string };
}

/** ioredis connection options of `redis` (readiness probe, BullMQ). TLS verifies the certificate
 * against the host: SNI servername only for a DNS name (an IP address is not a valid SNI name; Node
 * then checks the IP against the certificate's IP SANs). The result holds the password: pass it to
 * ioredis, never log or keep it. */
export function redisOptions(redis: ApiRedisConfig): RedisConnectionOptions {
  return {
    host: redis.host,
    port: redis.port,
    ...(redis.db ? { db: redis.db } : {}),
    ...(redis.username === undefined ? {} : { username: redis.username }),
    ...(redis.password === undefined ? {} : { password: redis.password() }),
    ...(redis.tls
      ? {
          tls: {
            ...(isIP(redis.host) ? {} : { servername: redis.host }),
            ...(redis.tls.ca === undefined ? {} : { ca: redis.tls.ca }),
          },
        }
      : {}),
  };
}

export const API_CONFIG = Symbol('API_CONFIG');

/** Constructor-parameter decorator: `constructor(@InjectApiConfig() config: ApiConfig)`. */
export const InjectApiConfig = (): ParameterDecorator => Inject(API_CONFIG);

@Global()
@Module({})
export class ApiConfigModule {
  static forRoot(config: ApiConfig): DynamicModule {
    // A frozen copy (the caller's object is left alone), so no provider can change settings another
    // one already read. The password and master key stay functions in the copy.
    const value: ApiConfig = Object.freeze({
      ...config,
      channel: Object.freeze({ ...config.channel }),
      pushDelivery: Object.freeze({ ...config.pushDelivery }),
      database: Object.freeze({ ...config.database }),
      crypto: Object.freeze({ ...config.crypto }),
      redis: Object.freeze({ ...config.redis }),
      tenancy: Object.freeze({ ...config.tenancy }),
      ...(config.push === undefined ? {} : { push: Object.freeze({ ...config.push }) }),
      ...(config.auth === undefined ? {} : { auth: Object.freeze({ ...config.auth }) }),
      ...(config.platformAuth === undefined
        ? {}
        : { platformAuth: Object.freeze({ ...config.platformAuth }) }),
      ...(config.trustProxy === undefined
        ? {}
        : { trustProxy: Object.freeze([...config.trustProxy]) }),
    });
    return {
      module: ApiConfigModule,
      providers: [{ provide: API_CONFIG, useValue: value }],
      exports: [API_CONFIG],
    };
  }
}
