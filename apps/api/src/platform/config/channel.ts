// Brief §4, erd.md §8: the per-branch limit is checked in the service under a per-branch lock.
import { z } from 'zod';
import { ZALO_PROFILE_WAIT_MS } from '@spamkt/shared';
import { ConfigError, type Env } from './config.module.js';

export const CHANNEL_ACCOUNTS_PER_BRANCH_DEFAULT = 1;
export const CHANNEL_ACCOUNTS_PER_BRANCH_MAX = 20;

export interface ApiChannelConfig {
  readonly accountsPerBranch: number;
  readonly ingest: { readonly maxAttempts: number; readonly concurrency: number };
  /** 0 (default) disables inline lookups so ingest never waits on the gateway; positive is opt-in, at most the gateway profile wait (10 seconds). */
  readonly profileInlineWaitMs: number;
}

const limitSchema = z
  .string()
  .regex(/^[0-9]{1,2}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(CHANNEL_ACCOUNTS_PER_BRANCH_MAX));

function profileInlineWaitMs(env: Env): number {
  const raw = env.ZALO_PROFILE_INLINE_WAIT_MS;
  if (raw === undefined || raw === '') return 0;
  const parsed = z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(0).max(ZALO_PROFILE_WAIT_MS))
    .safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError([], ['ZALO_PROFILE_INLINE_WAIT_MS'], {
      ZALO_PROFILE_INLINE_WAIT_MS: 'must be a whole number from 0 to its documented maximum',
    });
  }
  return parsed.data;
}

function integer(env: Env, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = limitSchema.pipe(z.number().max(max)).safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError([], [name], {
      [name]: 'must be a whole number from 1 to its documented maximum',
    });
  }
  return parsed.data;
}
export function loadChannelConfig(env: Env): ApiChannelConfig {
  return Object.freeze({
    accountsPerBranch: integer(
      env,
      'CHANNEL_ACCOUNTS_PER_BRANCH',
      CHANNEL_ACCOUNTS_PER_BRANCH_DEFAULT,
      CHANNEL_ACCOUNTS_PER_BRANCH_MAX,
    ),
    ingest: Object.freeze({
      maxAttempts: integer(env, 'CORE_INGEST_MAX_ATTEMPTS', 5, 20),
      concurrency: integer(env, 'CORE_INGEST_CONCURRENCY', 4, 16),
    }),
    profileInlineWaitMs: profileInlineWaitMs(env),
  });
}
