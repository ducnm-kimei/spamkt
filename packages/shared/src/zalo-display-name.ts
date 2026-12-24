// Zalo display name from `getUserInfo` (S15-09): shared by the gateway parser and the profile
// reply schema. Pure and total: blank, NUL, overlong or non-string input becomes null; nothing is
// logged. The 200 code-point cap matches contact discovery (channel_contacts.display_name).
import { z } from 'zod';

export const ZALO_DISPLAY_NAME_MAX = 200;

export function normalizeZaloDisplayName(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let trimmed: string;
  try {
    trimmed = input.trim();
  } catch {
    return null;
  }
  if (trimmed === '' || trimmed.includes('\u0000')) return null;
  return [...trimmed].length > ZALO_DISPLAY_NAME_MAX ? null : trimmed;
}

/** Zod field for gateway/API payloads: a missing key or unusable value becomes null. */
export const zaloDisplayNameField = z
  .unknown()
  .optional()
  .transform((value) => normalizeZaloDisplayName(value));
