// S6-08a/b/c/d: campaign API contract (create/patch/action bodies, list query, DTO, error codes). Pure.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import {
  type CampaignAudienceOptions,
  campaignAudienceOptionsSchema,
  isInSendWindow,
} from './campaign-rules.ts';
import type {
  CampaignContinuousKind,
  CampaignEnrollmentDto,
  CampaignStep,
  CampaignTrigger,
} from './campaign-continuous.ts';
import type { CampaignSettings } from './campaign-settings.ts';
import {
  CAMPAIGN_STATUSES,
  type CampaignPauseReason,
  type CampaignStatus,
} from './campaign-status.ts';

export const CAMPAIGN_ERROR_CODES = {
  TEMPLATE_INVALID: 'TEMPLATE_INVALID',
  TRIGGER_INVALID: 'TRIGGER_INVALID',
  STEPS_INVALID: 'STEPS_INVALID',
  END_DATE_REQUIRED: 'END_DATE_REQUIRED',
  END_DATE_INVALID: 'END_DATE_INVALID',
  OUTSIDE_SEND_WINDOW: 'OUTSIDE_SEND_WINDOW',
  CAMPAIGN_KIND_UNAVAILABLE: 'CAMPAIGN_KIND_UNAVAILABLE',
  CAMPAIGN_DISABLED: 'CAMPAIGN_DISABLED',
  CAMPAIGN_LIMIT_REACHED: 'CAMPAIGN_LIMIT_REACHED',
  CAMPAIGN_SELF_APPROVAL: 'CAMPAIGN_SELF_APPROVAL',
  CAMPAIGN_CHANNEL_UNAVAILABLE: 'CAMPAIGN_CHANNEL_UNAVAILABLE',
  CAMPAIGN_SEGMENT_UNAVAILABLE: 'CAMPAIGN_SEGMENT_UNAVAILABLE',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  CAMPAIGN_SETTINGS_INVALID: 'CAMPAIGN_SETTINGS_INVALID',
  CAMPAIGN_IMAGE_UNAVAILABLE: 'CAMPAIGN_IMAGE_UNAVAILABLE',
} as const;

export const CAMPAIGN_LIMITS = {
  activePerBranch: 5,
  recipientsPerCampaign: 5000,
  channelAccountsPerCampaign: 20,
} as const;

/**
 * S15-08b (ADR 0003 M11): the Zalo accounts a campaign sends through, 1-20 distinct ids (compared
 * case-insensitively). The first one is the primary (campaigns.channel_account_id).
 */
export const campaignAccountIdsSchema = z
  .array(z.uuid())
  .min(1)
  .max(CAMPAIGN_LIMITS.channelAccountsPerCampaign)
  .refine(
    (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
    'duplicate account',
  );
/** Exactly one of the old single `channelAccountId` or the `channelAccountIds` set. */
export const oneAccountForm = (b: { channelAccountId?: unknown; channelAccountIds?: unknown }) =>
  (b.channelAccountId === undefined) !== (b.channelAccountIds === undefined);
/** Pure: the ordered account set of a create body (lower-cased; the first is the primary). */
export function campaignAccountIdsOf(b: {
  channelAccountId?: string | undefined;
  channelAccountIds?: readonly string[] | undefined;
}): string[] {
  const ids = b.channelAccountIds ?? (b.channelAccountId === undefined ? [] : [b.channelAccountId]);
  return ids.map((id) => id.toLowerCase());
}

/** US-CMP-26: the one image of a broadcast campaign (Q-56, owner 26/12/2026). */
export const CAMPAIGN_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png'] as const;
export type CampaignImageMimeType = (typeof CAMPAIGN_IMAGE_MIME_TYPES)[number];
export const MAX_CAMPAIGN_IMAGE_BYTES = 5 * 1024 * 1024;
export interface CampaignImageDto {
  mimeType: CampaignImageMimeType;
  sizeBytes: number;
  width: number;
  height: number;
}

const campaignName = z
  .string()
  .refine((s) => !s.includes('\u0000') && isWellFormedText(s), 'NUL or lone surrogate')
  .transform((s) => s.trim())
  .refine((s) => [...s].length >= 1 && [...s].length <= 120, 'not 1-120 chars');

export const campaignCreateSchema = z
  .strictObject({
    name: campaignName,
    branchId: z.uuid(),
    channelAccountId: z.uuid().optional(),
    channelAccountIds: campaignAccountIdsSchema.optional(),
    segmentId: z.uuid(),
    template: z.string().max(4000),
    startsAt: z.iso.datetime({ offset: true }).nullable(),
    kind: z.string().max(40).optional(),
    audienceOptions: campaignAudienceOptionsSchema.optional(),
    /** An id from POST /campaigns/images; null or absent = text only. */
    imageId: z.uuid().nullable().optional(),
  })
  .refine(oneAccountForm, { message: 'channelAccountId xor channelAccountIds' });
export type CampaignCreateBody = z.infer<typeof campaignCreateSchema>;

// S6-08b: optimistic lock of every campaign write (campaigns.version is an int4).
const campaignVersion = z.number().int().min(1).max(2147483647);
/** Editable content only: branch, sending account and kind are immutable (no UPDATE grant). */
export const campaignPatchSchema = z.strictObject({
  version: campaignVersion,
  name: campaignName.optional(),
  segmentId: z.uuid().optional(),
  template: z.string().max(4000).optional(),
  startsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  audienceOptions: campaignAudienceOptionsSchema.optional(),
  /** Absent = unchanged; null removes the image. */
  imageId: z.uuid().nullable().optional(),
});
export type CampaignPatchBody = z.infer<typeof campaignPatchSchema>;
/**
 * S7-06c: continuous (event/drip/reactivation) create and patch envelopes. Only the root keys are
 * strict here; trigger, steps and endsAt are checked by validateCampaignContinuousConfig after the
 * caller's scope so each failure keeps its own code (unknown nested key 400, else 422). No start
 * time: activation owns it. Branch, account and kind are immutable on patch.
 */
export const campaignContinuousCreateEnvelopeSchema = z
  .strictObject({
    name: campaignName,
    branchId: z.uuid(),
    channelAccountId: z.uuid().optional(),
    channelAccountIds: campaignAccountIdsSchema.optional(),
    kind: z.string().max(40),
    segmentId: z.uuid().nullable().optional(),
    trigger: z.unknown().optional(),
    steps: z.unknown().optional(),
    endsAt: z.unknown().optional(),
  })
  .refine(oneAccountForm, { message: 'channelAccountId xor channelAccountIds' });
export const campaignContinuousPatchEnvelopeSchema = z.strictObject({
  version: campaignVersion,
  name: campaignName.optional(),
  segmentId: z.uuid().nullable().optional(),
  trigger: z.unknown().optional(),
  steps: z.unknown().optional(),
  endsAt: z.unknown().optional(),
});
/** A create body is continuous when it names a kind other than broadcast (unknown kinds included). */
export function isContinuousCampaignBody(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || !('kind' in raw)) return false;
  const kind = (raw as { kind?: unknown }).kind;
  return kind !== undefined && kind !== 'broadcast';
}
/** Body of submit, pause and cancel. */
export const campaignActionBodySchema = z.strictObject({ version: campaignVersion });
/** S6-08c: body of reject. The reason lives only in campaigns.rejection_reason (never audit/log). */
export const campaignRejectSchema = z.strictObject({
  version: campaignVersion,
  reason: z
    .string()
    .max(4000)
    .refine((s) => !s.includes('\u0000') && isWellFormedText(s), 'NUL or lone surrogate')
    .transform((s) => s.trim())
    .refine((s) => [...s].length >= 1 && [...s].length <= 500, 'not 1-500 chars'),
});
export type CampaignRejectBody = z.infer<typeof campaignRejectSchema>;

export const campaignListQuerySchema = z.strictObject({
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  branchId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  cursor: z.string().max(200).optional(),
});
export type CampaignListQuery = z.infer<typeof campaignListQuerySchema>;

// S6-08d: recipients list of one campaign; reason is a code (same format as the CHECK).
export const CAMPAIGN_RECIPIENT_STATUSES = [
  'pending',
  'queued',
  'sent',
  'failed',
  'skipped',
] as const;
export type CampaignRecipientStatus = (typeof CAMPAIGN_RECIPIENT_STATUSES)[number];
/** What reads show: `unknown` is a stored `sent` whose message has no confirmed result (S35-02c). */
export const CAMPAIGN_RECIPIENT_VIEW_STATUSES = [
  ...CAMPAIGN_RECIPIENT_STATUSES,
  'unknown',
] as const;
export type CampaignRecipientViewStatus = (typeof CAMPAIGN_RECIPIENT_VIEW_STATUSES)[number];
export const campaignRecipientQuerySchema = z.strictObject({
  status: z.enum(CAMPAIGN_RECIPIENT_VIEW_STATUSES).optional(),
  reason: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/)
    .optional(),
  step: z.coerce.number().int().min(1).max(5).optional(),
  enrollmentId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
  cursor: z.string().max(200).optional(),
});
export type CampaignRecipientQuery = z.infer<typeof campaignRecipientQuerySchema>;

/** Name, masked phone and conversation are null outside the caller's customer/chat scope. */
export interface CampaignRecipientDto {
  id: string;
  customerId: string;
  shortId: string;
  name: string | null;
  phone: string | null;
  conversationId: string | null;
  status: CampaignRecipientViewStatus;
  reasonCode: string | null;
  queuedAt: string | null;
  decidedAt: string | null;
  enrollmentId?: string | null;
  stepNo?: number;
  dueAt?: string | null;
  repliedAt?: string | null;
}
export const campaignReplyQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(30),
  cursor: z.string().max(200).optional(),
});
/** One recipient who replied, with that first attributed reply. Conversation, message and content
 * are null outside the caller's chat scope; name and phone outside the customer scope. */
export interface CampaignReplyDto {
  id: string;
  shortId: string;
  name: string | null;
  phone: string | null;
  stepNo: number;
  repliedAt: string;
  conversationId: string | null;
  messageId: string | null;
  contentKind: string | null;
  /** Phones are always masked; null for a recalled or non-text message without a caption. */
  text: string | null;
  recalled: boolean;
}
/** S7-06f: enrollment status reads expose the anchor; chat links belong only to recipients. */
export type CampaignEnrollmentReadDto = Pick<
  CampaignEnrollmentDto,
  | 'id'
  | 'customerId'
  | 'shortId'
  | 'name'
  | 'phone'
  | 'triggerType'
  | 'currentStep'
  | 'status'
  | 'stopReason'
  | 'createdAt'
  | 'endedAt'
> & {
  anchorAt: string | null;
};
export interface CampaignHistoryDto {
  fromStatus: CampaignStatus | null;
  toStatus: CampaignStatus;
  actorUserId: string | null;
  reasonCode: string | null;
  createdAt: string;
}
export type CampaignRecipientCounts = Record<CampaignRecipientViewStatus, number>;

/** A start must be in the future and inside the tenant's local send window. */
export function startsAtAllowed(
  startsAtMs: number,
  nowMs: number,
  s: Pick<CampaignSettings, 'sendWindowStart' | 'sendWindowEnd'>,
): boolean {
  return startsAtMs > nowMs && isInSendWindow(startsAtMs, s.sendWindowStart, s.sendWindowEnd);
}

/** Common campaign metadata as the API returns it (every column but tenant_id; times ISO UTC). */
interface CampaignDtoBase {
  id: string;
  branchId: string;
  /** The primary account (first of channelAccountIds). */
  channelAccountId: string;
  /** S15-08b: the campaign's account set, primary first; immutable after creation. */
  channelAccountIds: string[];
  name: string;
  status: CampaignStatus;
  filterSnapshot: Record<string, unknown> | null;
  filterVersion: number | null;
  rulesSnapshot: Record<string, unknown> | null;
  startsAt: string | null;
  createdBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectionReason: string | null;
  pausedBy: string | null;
  pauseReason: CampaignPauseReason | null;
  pausedAt: string | null;
  editedSinceApproval: boolean;
  completedAt: string | null;
  cancelledAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  recipientCounts: CampaignRecipientCounts;
  /** Optional for legacy broadcast responses; emitted for continuous rows. */
  endsAt?: string | null;
  segmentBaselineAt?: string | null;
  lastTickAt?: string | null;
}

/** Existing broadcast DTO shape; continuous-only fields are omitted from broadcast responses. */
export interface BroadcastCampaignDto extends CampaignDtoBase {
  kind: 'broadcast';
  /** Owner 25/12/2026; absent reads as CAMPAIGN_AUDIENCE_DEFAULTS. */
  audienceOptions?: CampaignAudienceOptions;
  segmentId: string;
  template: string;
  /** US-CMP-26; absent reads as null. The signed link is GET /campaigns/{id}/image. */
  image?: CampaignImageDto | null;
  /** The uploaded list of its segment is still being looked up, so recipients may be added. */
  listGrowing?: boolean;
  trigger?: null;
  steps?: null;
}

/** Stored continuous configuration, exposed read-only until its write and dispatch phases land. */
export interface ContinuousCampaignDto extends CampaignDtoBase {
  kind: CampaignContinuousKind;
  segmentId: string | null;
  template: null;
  trigger: CampaignTrigger;
  steps: CampaignStep[];
  endsAt: string | null;
  segmentBaselineAt: string | null;
  lastTickAt: string | null;
}

export type CampaignDto = BroadcastCampaignDto | ContinuousCampaignDto;
