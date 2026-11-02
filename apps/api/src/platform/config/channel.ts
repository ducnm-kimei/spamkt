// Brief §4, erd.md §8: the per-branch limit is checked in the service under a per-branch lock.
import { z } from 'zod';
import { ConfigError, type Env } from './config.module.js';

export const CHANNEL_ACCOUNTS_PER_BRANCH_DEFAULT = 1;
export const CHANNEL_ACCOUNTS_PER_BRANCH_MAX = 20;

export interface ApiChannelConfig {
  readonly accountsPerBranch: number;
}

const limitSchema = z
  .string()
  .regex(/^[0-9]{1,2}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(CHANNEL_ACCOUNTS_PER_BRANCH_MAX));

export function loadChannelConfig(env: Env): ApiChannelConfig {
  const raw = env.CHANNEL_ACCOUNTS_PER_BRANCH;
  if (raw === undefined || raw === '') {
    return Object.freeze({ accountsPerBranch: CHANNEL_ACCOUNTS_PER_BRANCH_DEFAULT });
  }
  const parsed = limitSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError([], ['CHANNEL_ACCOUNTS_PER_BRANCH'], {
      CHANNEL_ACCOUNTS_PER_BRANCH: 'must be a whole number from 1 to its documented maximum',
    });
  }
  return Object.freeze({ accountsPerBranch: parsed.data });
}
