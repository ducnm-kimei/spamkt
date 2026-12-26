'use client';
// One mapping from an API error to the campaign/segment error sentence (S6-13). Code first, then
// status; anything that is not an ApiError is generic.
import { useTranslations } from 'use-intl';
import { CAMPAIGN_ERROR_CODES, CHAT_IMAGE_ERROR_CODES, SEGMENT_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from '@/lib/api/client';

export type CampaignErrorKey =
  | 'segmentInUse'
  | 'segmentNameTaken'
  | 'versionConflict'
  | 'invalidTransition'
  | 'limitReached'
  | 'outsideWindow'
  | 'templateInvalid'
  | 'kindUnavailable'
  | 'channelUnavailable'
  | 'segmentUnavailable'
  | 'selfApproval'
  | 'imageUnavailable'
  | 'imageTooLarge'
  | 'imageUnsupported'
  | 'imageInvalid'
  | 'disabled'
  | 'invalid'
  | 'forbidden'
  | 'notFound'
  | 'generic';

const BY_CODE: Readonly<Record<string, CampaignErrorKey>> = {
  [SEGMENT_ERROR_CODES.SEGMENT_IN_USE]: 'segmentInUse',
  [SEGMENT_ERROR_CODES.SEGMENT_NAME_TAKEN]: 'segmentNameTaken',
  [CAMPAIGN_ERROR_CODES.VERSION_CONFLICT]: 'versionConflict',
  [CAMPAIGN_ERROR_CODES.INVALID_TRANSITION]: 'invalidTransition',
  [CAMPAIGN_ERROR_CODES.CAMPAIGN_LIMIT_REACHED]: 'limitReached',
  [CAMPAIGN_ERROR_CODES.OUTSIDE_SEND_WINDOW]: 'outsideWindow',
  [CAMPAIGN_ERROR_CODES.TEMPLATE_INVALID]: 'templateInvalid',
  [CAMPAIGN_ERROR_CODES.CAMPAIGN_KIND_UNAVAILABLE]: 'kindUnavailable',
  [CAMPAIGN_ERROR_CODES.CAMPAIGN_CHANNEL_UNAVAILABLE]: 'channelUnavailable',
  [CAMPAIGN_ERROR_CODES.CAMPAIGN_SEGMENT_UNAVAILABLE]: 'segmentUnavailable',
  [CAMPAIGN_ERROR_CODES.CAMPAIGN_SELF_APPROVAL]: 'selfApproval',
  [CAMPAIGN_ERROR_CODES.CAMPAIGN_DISABLED]: 'disabled',
  [CAMPAIGN_ERROR_CODES.CAMPAIGN_IMAGE_UNAVAILABLE]: 'imageUnavailable',
  [CHAT_IMAGE_ERROR_CODES.IMAGE_TOO_LARGE]: 'imageTooLarge',
  [CHAT_IMAGE_ERROR_CODES.IMAGE_UNSUPPORTED]: 'imageUnsupported',
  [CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID]: 'imageInvalid',
};

const BY_STATUS: Readonly<Record<number, CampaignErrorKey>> = {
  400: 'invalid',
  403: 'forbidden',
  404: 'notFound',
};

export function campaignErrorKey(error: unknown): CampaignErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  return (
    (Object.hasOwn(BY_CODE, error.code) ? BY_CODE[error.code] : undefined) ??
    BY_STATUS[error.status] ??
    'generic'
  );
}

export function useCampaignErrorText(): (error: unknown) => string {
  const t = useTranslations('campaign');
  return (error) => {
    const key = campaignErrorKey(error);
    return key === 'disabled' ? t('disabled') : t(`errors.${key}`);
  };
}
