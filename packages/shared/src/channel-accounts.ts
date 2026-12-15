// S2-11; US-CH-01/04/05; CLAUDE.md invariants 2, 3, 7: scoped channel.connect (S15-03b, ADR 0003
// M9), bounded public views; the branch lists carry ids and the default flag only.
import { z } from 'zod';
import { CHANNEL_KINDS, sessionStateSchema } from './messaging.ts';
import { MAX_ZALO_QR_IMAGE_CHARS, ZALO_QR_IMAGE_PATTERN } from './zalo-streams.ts';

/** HTTP 409, except CHANNEL_DEFAULT_INVALID (422). */
export const CHANNEL_ACCOUNT_ERROR_CODES = {
  CHANNEL_ACCOUNT_LIMIT: 'CHANNEL_ACCOUNT_LIMIT',
  CHANNEL_RESCAN_CONFIRM_REQUIRED: 'CHANNEL_RESCAN_CONFIRM_REQUIRED',
  /** A phone history sync needs a live (connected) session. */
  CHANNEL_SYNC_NOT_CONNECTED: 'CHANNEL_SYNC_NOT_CONNECTED',
  /** S15-03b (ADR 0003 M9): an active account would lose its last branch. */
  CHANNEL_ACCOUNT_NEEDS_BRANCH: 'CHANNEL_ACCOUNT_NEEDS_BRANCH',
  /** S15-03b: the default is not one of the branch's requested active accounts. */
  CHANNEL_DEFAULT_INVALID: 'CHANNEL_DEFAULT_INVALID',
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
/** S15-03b: at most this many accounts per branch-links page, and branch rows per account. */
export const CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS = 100;
export const CHANNEL_ACCOUNT_BRANCHES_MAX = 500;
export const channelBranchLinksQuerySchema = channelAccountListQuerySchema.omit({ branchId: true });
export const channelBranchLinksSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        channelAccountId: z.uuid(),
        branches: z
          .array(z.strictObject({ branchId: z.uuid(), isDefault: z.boolean() }))
          .max(CHANNEL_ACCOUNT_BRANCHES_MAX),
      }),
    )
    .max(CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS),
  nextCursor: z.uuid().nullable(),
});
export const channelBranchLinksUpdateRequestSchema = z.strictObject({
  channelAccountIds: z
    .array(z.uuid())
    .max(CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: 'Account ids must be distinct',
    }),
  defaultChannelAccountId: z.uuid().nullable(),
});
export const channelBranchLinksUpdateSchema = z.strictObject({
  branchId: z.uuid(),
  /** Ascending. */
  channelAccountIds: z.array(z.uuid()).max(CHANNEL_BRANCH_LINKS_MAX_ACCOUNTS),
  defaultChannelAccountId: z.uuid().nullable(),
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
export type ChannelBranchLinks = z.infer<typeof channelBranchLinksSchema>;
export type ChannelBranchLinksQuery = z.input<typeof channelBranchLinksQuerySchema>;
export type ChannelBranchLinksUpdateRequest = z.infer<typeof channelBranchLinksUpdateRequestSchema>;
export type ChannelBranchLinksUpdate = z.infer<typeof channelBranchLinksUpdateSchema>;
