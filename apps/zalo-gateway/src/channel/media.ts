// Shared allowlist and bounded reader; keep existing gateway imports compatible.
export {
  ZALO_CDN_HOST_SUFFIXES,
  DEFAULT_MEDIA_TIMEOUT_MS,
  MediaError,
  allowedMediaUrl,
  safeContentType,
  looksLikeHtml,
  downloadMedia,
  type MediaErrorCode,
  type MediaRequestInit,
  type MediaResponse,
  type MediaFetch,
  type MediaDeps,
} from '@spamkt/shared';
