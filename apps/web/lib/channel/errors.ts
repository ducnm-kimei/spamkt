// Kênh Zalo failures as a message key under `channel.errors` (stable ApiProblem codes, never server
// text), like lib/settings/errors.ts.
import { BRANCH_ERROR_CODES, CHANNEL_ACCOUNT_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from '../api/client';

export type ChannelErrorKey =
  | 'limit'
  | 'confirmRequired'
  | 'syncNotConnected'
  | 'archivedBranch'
  | 'forbidden'
  | 'notFound'
  | 'unavailable'
  | 'generic';

export function channelErrorKey(error: unknown): ChannelErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_ACCOUNT_LIMIT:
      return 'limit';
    case CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_RESCAN_CONFIRM_REQUIRED:
      return 'confirmRequired';
    case CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_SYNC_NOT_CONNECTED:
      return 'syncNotConnected';
    case BRANCH_ERROR_CODES.BRANCH_ARCHIVED:
      return 'archivedBranch';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.status === 503) return 'unavailable';
  return 'generic';
}
