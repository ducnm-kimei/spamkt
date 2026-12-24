// S3-13a; US-CUS-07: the customer timeline, newest first, merged from one source per item kind.
// Every item kind is filtered by its own permission on the server; phones in item text are
// always masked. Later phases add item variants here (S3-13b: assignee, merge, consent,
// profile_change; S3-13c: conversation_day, internal_note; S3-13d: clinical; S7-13: campaign).
import { z } from 'zod';
import { APPOINTMENT_SOURCES } from './appointment-status.ts';
import { CUSTOMER_ASSIGNEE_KINDS, CUSTOMER_STAGES, CUSTOMER_TIERS } from './customers.ts';

/** Byte (COLLATE "C") order: the cursor's tie-break. S4 appends 'appointment'. */
export const TIMELINE_KINDS = [
  'appointment',
  'assignee',
  'campaign',
  'clinical',
  'consent',
  'conversation_day',
  'customer_note',
  'internal_note',
  'merge',
  'order_return',
  'package_conversion',
  'profile_change',
] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];
export const TIMELINE_PAGE_MAX = 30;

const kinds = z
  .string()
  .max(200)
  .transform((s) => (s === '' ? [] : s.split(',')))
  .pipe(z.array(z.enum(TIMELINE_KINDS)).refine((l) => new Set(l).size === l.length)) // no repeat
  .transform((list) => (list.length === 0 ? undefined : list));
export const customerTimelineQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(300).optional(),
  /** Comma-separated; absent or empty: every kind. */
  kinds: kinds.optional(),
  limit: z.coerce.number().int().min(1).max(TIMELINE_PAGE_MAX).default(TIMELINE_PAGE_MAX),
});
export type CustomerTimelineQuery = z.infer<typeof customerTimelineQuerySchema>;

// Lengths in Unicode code points, as char_length and cutOf count them (not UTF-16 units).
const upTo = (max: number) => z.string().refine((s) => [...s].length <= max, `<= ${max} chars`);
export const timelineActorSchema = z.strictObject({ id: z.uuid(), name: upTo(200) });
export type TimelineActor = z.infer<typeof timelineActorSchema>;
const itemBase = { id: z.string().min(1).max(64), at: z.iso.datetime() };

export const customerNoteItemSchema = z.strictObject({
  kind: z.literal('customer_note'),
  ...itemBase,
  author: timelineActorSchema,
  body: upTo(4000),
});
export type CustomerNoteItem = z.infer<typeof customerNoteItemSchema>;

export const appointmentItemSchema = z.strictObject({
  kind: z.literal('appointment'),
  ...itemBase,
  serviceName: upTo(200),
  status: z.string().min(1).max(40),
  source: z.enum(APPOINTMENT_SOURCES),
});
export type AppointmentItem = z.infer<typeof appointmentItemSchema>;

// S3-13b: assignee events, merges, consents and tier/stage/tag changes; every name masked.
export const assigneeItemSchema = z.strictObject({
  kind: z.literal('assignee'),
  ...itemBase,
  user: timelineActorSchema,
  assigneeKind: z.enum(CUSTOMER_ASSIGNEE_KINDS),
  action: z.enum(['assigned', 'unassigned']),
  source: z.enum(['self_first_reply', 'manager', 'system']),
  /** null: the assignee itself (a self assignment). */
  actor: timelineActorSchema.nullable(),
});
export type AssigneeItem = z.infer<typeof assigneeItemSchema>;

/** Who merged a profile into this one; nothing of the merged profile. */
export const mergeItemSchema = z.strictObject({
  kind: z.literal('merge'),
  ...itemBase,
  actor: timelineActorSchema,
});
export type MergeItem = z.infer<typeof mergeItemSchema>;

const namedRef = z.strictObject({ id: z.uuid(), name: upTo(200) });
export const consentItemSchema = z.strictObject({
  kind: z.literal('consent'),
  ...itemBase,
  consentKind: z.enum(['clinical_data']),
  status: z.enum(['granted', 'withdrawn']),
  textVersion: z.string().max(40),
  method: z.enum(['staff_attested', 'customer_link', 'paper']),
  recordedBy: timelineActorSchema,
  branch: namedRef,
});
export type ConsentItem = z.infer<typeof consentItemSchema>;

export const profileChangeSchema = z.discriminatedUnion('field', [
  z.strictObject({
    field: z.literal('tier'),
    from: z.enum(CUSTOMER_TIERS).nullable(),
    to: z.enum(CUSTOMER_TIERS),
  }),
  z.strictObject({
    field: z.literal('stage'),
    from: z.enum(CUSTOMER_STAGES).nullable(),
    to: z.enum(CUSTOMER_STAGES),
  }),
  z.strictObject({
    field: z.literal('tag'),
    action: z.enum(['added', 'removed']),
    tag: namedRef,
  }),
]);
export type ProfileChange = z.infer<typeof profileChangeSchema>;
export const profileChangeItemSchema = z.strictObject({
  kind: z.literal('profile_change'),
  ...itemBase,
  actor: timelineActorSchema.nullable(),
  changes: z.array(profileChangeSchema).min(1).max(2),
});
export type ProfileChangeItem = z.infer<typeof profileChangeItemSchema>;

// S3-13c: per conversation, filtered by the inbox's own scope. A conversation day groups the
// messages of one conversation on one Asia/Ho_Chi_Minh day; `at` = `lastAt`; preview: the last
// message's text when it is text and not recalled (else null), phones masked.
export const conversationDayItemSchema = z.strictObject({
  kind: z.literal('conversation_day'),
  ...itemBase,
  conversationId: z.uuid(),
  day: z.iso.date(),
  branch: namedRef,
  messageCount: z.number().int().min(1),
  firstAt: z.iso.datetime(),
  lastAt: z.iso.datetime(),
  preview: upTo(220).nullable(),
});
export type ConversationDayItem = z.infer<typeof conversationDayItemSchema>;
export const internalNoteItemSchema = z.strictObject({
  kind: z.literal('internal_note'),
  ...itemBase,
  conversationId: z.uuid(),
  author: timelineActorSchema,
  body: upTo(4000),
});
export type InternalNoteItem = z.infer<typeof internalNoteItemSchema>;

// S3-13d: a skin/health record (note, photo or profile) changed: a fixed title only, never its
// content, kind or author; shown with customer.clinical.view covering the customer, no view logged.
export const clinicalItemSchema = z.strictObject({
  kind: z.literal('clinical'),
  ...itemBase,
  title: z.literal('clinical_record_updated'),
});
export type ClinicalItem = z.infer<typeof clinicalItemSchema>;

// S7-13: a campaign message sent or failed to the customer (any merged profile); no content.
export const campaignItemSchema = z.strictObject({
  kind: z.literal('campaign'),
  ...itemBase,
  /** null: the viewer holds neither campaign.create nor campaign.approve over the campaign's branch. */
  campaignName: upTo(200).nullable(),
  status: z.enum(['sent', 'failed']),
});
export type CampaignItem = z.infer<typeof campaignItemSchema>;

// S33-06d: one returned order line, and package sessions turned into balance (or given back); no
// reason, no actor.
export const orderReturnItemSchema = z.strictObject({
  kind: z.literal('order_return'),
  ...itemBase,
  itemName: upTo(200),
  quantity: z.int().min(1),
  valueVnd: z.int().min(0),
  /** null: a service line, nothing goes back to stock. */
  handling: z.enum(['restock', 'discard']).nullable(),
});
export type OrderReturnItem = z.infer<typeof orderReturnItemSchema>;
export const packageConversionItemSchema = z.strictObject({
  kind: z.literal('package_conversion'),
  ...itemBase,
  action: z.enum(['converted', 'reversed']),
  serviceName: upTo(200),
  packageTitle: upTo(200),
  sessions: z.int().min(1),
  valueVnd: z.int().min(0),
});
export type PackageConversionItem = z.infer<typeof packageConversionItemSchema>;

export const timelineItemSchema = z.discriminatedUnion('kind', [
  appointmentItemSchema,
  customerNoteItemSchema,
  assigneeItemSchema,
  mergeItemSchema,
  campaignItemSchema,
  consentItemSchema,
  profileChangeItemSchema,
  conversationDayItemSchema,
  internalNoteItemSchema,
  clinicalItemSchema,
  orderReturnItemSchema,
  packageConversionItemSchema,
]);
export type TimelineItem = z.infer<typeof timelineItemSchema>;
export const customerTimelinePageSchema = z.strictObject({
  items: z.array(timelineItemSchema).max(TIMELINE_PAGE_MAX),
  nextCursor: z.string().max(300).nullable(),
});
export type CustomerTimelinePage = z.infer<typeof customerTimelinePageSchema>;
