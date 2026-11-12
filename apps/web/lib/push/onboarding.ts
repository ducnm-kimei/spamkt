// S3-19e (US-PUSH-01; brainstorm §3.5; invariant 7): when the "Bật thông báo" dialog shows by
// itself, and the per-device "Để sau" flag. Pure: the storage is injected (read in an effect, never
// at render or import). The flag holds only the word 'later', nothing about the user or the push.
export const ONBOARDING_STORAGE_KEY = 'spamkt.push.onboarding';
export const SETTINGS_PUSH_PATH = '/cai-dat/thong-bao';

/** True once the user chose "Để sau" on this device. Any storage error counts as not dismissed. */
export function readDismissed(storage: Pick<Storage, 'getItem'> | undefined): boolean {
  try {
    return storage?.getItem(ONBOARDING_STORAGE_KEY) === 'later';
  } catch {
    return false;
  }
}

export function writeDismissed(storage: Pick<Storage, 'setItem'> | undefined): void {
  try {
    storage?.setItem(ONBOARDING_STORAGE_KEY, 'later');
  } catch {
    // Blocked storage: the dialog may show again next time; nothing else depends on the flag.
  }
}

export interface AutoShowInput {
  authenticated: boolean;
  devicesLoaded: boolean;
  vapidPublicKey: string | null;
  hasCurrentDevice: boolean;
  dismissed: boolean;
  pathname: string;
}

export function shouldAutoShow(input: AutoShowInput): boolean {
  return (
    input.authenticated &&
    input.devicesLoaded &&
    input.vapidPublicKey !== null &&
    !input.hasCurrentDevice &&
    !input.dismissed &&
    input.pathname !== SETTINGS_PUSH_PATH
  );
}
