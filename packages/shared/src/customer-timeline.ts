// S3-13a; US-CUS-07: the customer timeline, newest first, merged from one source per item kind.
// Every item kind is filtered by its own permission on the server; phones in item text are
// always masked. Later phases add item variants here.
import { z } from 'zod';

/** Byte (COLLATE "C") order: the cursor's tie-break. S4 appends 'appointment'. */
export const TIMELINE_KINDS = [
  'assignee',
  'clinical',
  'consent',
  'conversation_day',
  'customer_note',
  'internal_note',
  'merge',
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

export const timelineItemSchema = z.discriminatedUnion('kind', [customerNoteItemSchema]);
export type TimelineItem = z.infer<typeof timelineItemSchema>;
export const customerTimelinePageSchema = z.strictObject({
  items: z.array(timelineItemSchema).max(TIMELINE_PAGE_MAX),
  nextCursor: z.string().max(300).nullable(),
});
export type CustomerTimelinePage = z.infer<typeof customerTimelinePageSchema>;
