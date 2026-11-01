// Settings failures as a message key under `settings.errors` (stable ApiProblem codes, never server text).
import { API_ERROR_CODES, BRANCH_ERROR_CODES, OTP_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from '../api/client';

export type SettingsErrorKey =
  | 'nameTaken'
  | 'quota'
  | 'subscription'
  | 'lastActive'
  | 'archivedBranch'
  | 'otpChannel'
  | 'forbidden'
  | 'notFound'
  | 'invalid'
  | 'generic';

export function settingsErrorKey(error: unknown): SettingsErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case BRANCH_ERROR_CODES.BRANCH_NAME_TAKEN:
      return 'nameTaken';
    case BRANCH_ERROR_CODES.BRANCH_QUOTA_EXCEEDED:
      return 'quota';
    case BRANCH_ERROR_CODES.BRANCH_SUBSCRIPTION_MISSING:
      return 'subscription';
    case BRANCH_ERROR_CODES.BRANCH_LAST_ACTIVE:
      return 'lastActive';
    case BRANCH_ERROR_CODES.BRANCH_ARCHIVED:
      return 'archivedBranch';
    case OTP_ERROR_CODES.OTP_CHANNEL_UNAVAILABLE:
      return 'otpChannel';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.status === 400 || error.code === API_ERROR_CODES.BAD_REQUEST) return 'invalid';
  return 'generic';
}
