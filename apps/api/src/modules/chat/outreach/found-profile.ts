// S34-02b; CLAUDE.md invariants 5, 7, 10. The name and photo of the person a phone lookup found:
// what the account already stores, else one bounded question to the gateway. The photo is a signed
// link to our own storage or a small inline WebP; a Zalo CDN link never leaves the server and nothing
// is written here. Best effort: any failure is a missing name or photo, never an error or a log line.
import {
  downloadMedia,
  type MediaFetch,
  type MediaScheduler,
  maskPhonesInText,
  normalizeZaloDisplayName,
} from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import type { MediaStorage } from '../../../platform/storage/media-storage.js';
import { signAvatar } from '../../channel/avatar-view.js';
import { requestZaloProfile } from '../../channel/inbound/profile-client.js';
import { AVATAR_MAX_BYTES, makeAvatar } from '../media/avatar-image.js';
import type { LocalProfile } from './phone-lookup.repository.js';

export const FOUND_PROFILE_WAIT_MS = 3_000;
/** The cap of `avatarUrl` in customerZaloLookupResultSchema. */
const AVATAR_URL_MAX = 200_000;

export interface FoundProfileDeps {
  readonly redis: Redis;
  readonly storage: Pick<MediaStorage, 'createReadUrl'> | null;
  readonly fetch: MediaFetch;
  readonly request?: typeof requestZaloProfile;
}
export interface FoundProfileInput {
  readonly tenantId: string;
  readonly accountId: string;
  readonly uid: string;
  readonly local: LocalProfile;
}
export interface FoundProfile {
  /** As Zalo has it, phones included: for the sealed ticket only. */
  readonly rawName: string | null;
  /** The same name with phones masked, for the client. */
  readonly displayName: string | null;
  readonly avatarUrl: string | null;
}

const scheduler: MediaScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The CDN image as an inline 240x240 WebP, or null. */
async function inlineAvatar(
  fetch: MediaFetch,
  { tenantId, accountId: channelAccountId }: FoundProfileInput,
  href: string,
): Promise<string | null> {
  try {
    const { bytes } = await downloadMedia(
      { tenantId, channelAccountId, externalEventId: uuidv7(), href },
      { maxBytes: AVATAR_MAX_BYTES },
      {
        account: { tenantId, channelAccountId, kind: 'zalo_personal' },
        fetch,
        scheduler,
        timeoutMs: FOUND_PROFILE_WAIT_MS,
      },
    );
    const avatar = await makeAvatar(bytes);
    const url = `data:image/webp;base64,${Buffer.from(avatar.bytes).toString('base64')}`;
    return url.length <= AVATAR_URL_MAX ? url : null;
  } catch {
    return null;
  }
}

export async function foundProfile(
  deps: FoundProfileDeps,
  input: FoundProfileInput,
): Promise<FoundProfile> {
  const { tenantId, accountId, uid, local } = input;
  let rawName = normalizeZaloDisplayName(local.displayName);
  let avatarUrl = await signAvatar(deps.storage, tenantId, local.storageKey);
  if (rawName === null || avatarUrl === null) {
    const reply = await (deps.request ?? requestZaloProfile)(
      deps.redis,
      { tenantId, channelAccountId: accountId, uid },
      FOUND_PROFILE_WAIT_MS,
    ).catch(() => null);
    if (reply?.status === 'found') {
      rawName ??= normalizeZaloDisplayName(reply.displayName);
      if (avatarUrl === null && reply.avatarUrl !== null)
        avatarUrl = await inlineAvatar(deps.fetch, input, reply.avatarUrl);
    }
  }
  const displayName = rawName === null ? null : maskPhonesInText(rawName);
  return { rawName, displayName, avatarUrl };
}
