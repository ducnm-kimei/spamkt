// S2-11; US-CH-01/04/05; CLAUDE.md invariants 2, 3, 7: owner-only, bounded public views.
import { z } from 'zod';
import { CHANNEL_KINDS, sessionStateSchema } from './messaging.ts';
import { MAX_ZALO_QR_IMAGE_CHARS, ZALO_QR_IMAGE_PATTERN } from './zalo-streams.ts';

/** Both errors map to HTTP 409. */
export const CHANNEL_ACCOUNT_ERROR_CODES = {
  CHANNEL_ACCOUNT_LIMIT: 'CHANNEL_ACCOUNT_LIMIT',
  CHANNEL_RESCAN_CONFIRM_REQUIRED: 'CHANNEL_RESCAN_CONFIRM_REQUIRED',
} as const;
export const CHANNEL_ACCOUNT_LIST_DEFAULT_LIMIT = 50;
export const CHANNEL_ACCOUNT_LIST_MAX_LIMIT = 100;
export const CHANNEL_ACCOUNT_DESIRED_STATES = ['running', 'stopped'] as const;
const statusReasonSchema = z
  .string()
  .regex(/^[a-z0-9_]{1,64}$/)
  .nullable();
export const channelAccountSchema = z.strictObject({
  id: z.uuid(),
  branchId: z.uuid(),
  kind: z.enum(CHANNEL_KINDS),
  desiredState: z.enum(CHANNEL_ACCOUNT_DESIRED_STATES),
  sessionState: sessionStateSchema,
  statusReason: statusReasonSchema,
  statusChangedAt: z.iso.datetime(),
  lastConnectedAt: z.iso.datetime().nullable(),
  displayName: z.string().min(1).max(200).nullable(),
  createdAt: z.iso.datetime(),
});
export const channelAccountListQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(CHANNEL_ACCOUNT_LIST_MAX_LIMIT))
    .default(CHANNEL_ACCOUNT_LIST_DEFAULT_LIMIT),
  branchId: z.uuid().optional(),
});
export const channelAccountListSchema = z.strictObject({
  items: z.array(channelAccountSchema).max(CHANNEL_ACCOUNT_LIST_MAX_LIMIT),
  nextCursor: z.uuid().nullable(),
});
export const channelAccountCreateRequestSchema = z.strictObject({ branchId: z.uuid() });
export const channelAccountRescanRequestSchema = z.strictObject({
  confirm: z.boolean().optional(),
});
export const channelAccountQrImageSchema = z.strictObject({
  image: z.string().max(MAX_ZALO_QR_IMAGE_CHARS).regex(ZALO_QR_IMAGE_PATTERN),
  expiresAt: z.iso.datetime(),
});
export const channelAccountQrSchema = z.strictObject({
  id: z.uuid(),
  sessionState: sessionStateSchema,
  statusReason: statusReasonSchema,
  qr: channelAccountQrImageSchema.nullable(),
});
export type ChannelAccount = z.infer<typeof channelAccountSchema>;
export type ChannelAccountList = z.infer<typeof channelAccountListSchema>;
export type ChannelAccountListQuery = z.input<typeof channelAccountListQuerySchema>;
export type ChannelAccountCreateRequest = z.infer<typeof channelAccountCreateRequestSchema>;
export type ChannelAccountRescanRequest = z.infer<typeof channelAccountRescanRequestSchema>;
export type ChannelAccountQr = z.infer<typeof channelAccountQrSchema>;
