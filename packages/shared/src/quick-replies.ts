// S3-08; US-INB-13; permissions.md §7.1 item 2f; CLAUDE.md invariants 2, 7.
// Quick replies (message templates with variables): the shared contracts and the pure renderer the
// API uses to build ready-to-send text. The server renders and masks; the client never decides
// whether a phone number may be shown.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import type { ErrorCode } from './errors.ts';
import { maskPhonesInText } from './inbox.ts';
import { SEND_TEXT_MAX } from './messaging.ts';

export const QUICK_REPLY_MAX_PER_TENANT = 200;
export const QUICK_REPLY_TITLE_MAX = 100;
export const QUICK_REPLY_BODY_MAX = 2000;
export const QUICK_REPLY_VARIABLES = ['ten_khach', 'gio_hen'] as const;
export type QuickReplyVariable = (typeof QUICK_REPLY_VARIABLES)[number];

/** Business error codes of quick replies (errors.ts: modules own their codes). */
export const QUICK_REPLY_ERROR_CODES = {
  /** 409 create: the tenant already has QUICK_REPLY_MAX_PER_TENANT quick replies. */
  QUICK_REPLY_LIMIT_REACHED: 'QUICK_REPLY_LIMIT_REACHED',
  /** 409 create/edit: the same title already exists in the same place (branch or whole spa). */
  QUICK_REPLY_TITLE_TAKEN: 'QUICK_REPLY_TITLE_TAKEN',
  /** 409 edit/delete: the quick reply changed since the caller read it. */
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const satisfies Record<string, ErrorCode>;
export type QuickReplyErrorCode =
  (typeof QUICK_REPLY_ERROR_CODES)[keyof typeof QUICK_REPLY_ERROR_CODES];

const codePoints = (s: string) => [...s].length;
// Same rule as send text (messaging.ts sendContentSchema): not blank, min..max code points, no NUL
// (PostgreSQL text cannot store it) and no lone surrogate (not valid UTF-8). Kept as written.
const text = (max: number) =>
  z
    .string()
    .refine((s) => s.trim().length > 0 && codePoints(s) <= max, `blank or over ${max} chars`)
    .refine((s) => !s.includes('\u0000') && isWellFormedText(s), 'NUL or lone surrogate');
const title = text(QUICK_REPLY_TITLE_MAX);
const body = text(QUICK_REPLY_BODY_MAX);

/** `branchId` must be present: null is the whole spa, a uuid one branch. */
export const createQuickReplyBodySchema = z.strictObject({
  branchId: z.uuid().nullable(),
  title,
  body,
});
export type CreateQuickReplyBody = z.infer<typeof createQuickReplyBodySchema>;

/** Optimistic lock on `version`; the branch never moves (delete and re-create instead). */
export const updateQuickReplyBodySchema = z
  .strictObject({ version: z.int().min(1), title: title.optional(), body: body.optional() })
  .refine((b) => b.title !== undefined || b.body !== undefined, 'title or body required');
export type UpdateQuickReplyBody = z.infer<typeof updateQuickReplyBodySchema>;

export const quickReplySchema = z.strictObject({
  id: z.uuid(),
  branchId: z.uuid().nullable(),
  title: z.string(),
  body: z.string(),
  version: z.int().min(1),
  updatedAt: z.iso.datetime(),
  canEdit: z.boolean(),
});
export type QuickReply = z.infer<typeof quickReplySchema>;
export const quickReplyListSchema = z.strictObject({
  items: z.array(quickReplySchema).max(QUICK_REPLY_MAX_PER_TENANT),
});
export type QuickReplyList = z.infer<typeof quickReplyListSchema>;

const quickReplyVariableSchema = z.enum(QUICK_REPLY_VARIABLES);
/** A quick reply rendered for one conversation: `text` is what the composer receives. */
export const conversationQuickReplySchema = z
  .strictObject({
    id: z.uuid(),
    branchId: z.uuid().nullable(),
    /** S15-04c: the reply's branch name, for grouping by branch; null exactly when whole spa. */
    branchName: z.string().min(1).nullable(),
    title: z.string(),
    text: z.string().refine((s) => codePoints(s) <= SEND_TEXT_MAX, `over ${SEND_TEXT_MAX} chars`),
    missing: z
      .array(quickReplyVariableSchema)
      .max(QUICK_REPLY_VARIABLES.length)
      .refine((v) => new Set(v).size === v.length, 'duplicate variable'),
    tooLong: z.boolean(),
  })
  .refine((r) => (r.branchId === null) === (r.branchName === null), 'branchName iff branchId');
export type ConversationQuickReply = z.infer<typeof conversationQuickReplySchema>;
export const conversationQuickReplyListSchema = z.strictObject({
  items: z.array(conversationQuickReplySchema).max(QUICK_REPLY_MAX_PER_TENANT),
});
export type ConversationQuickReplyList = z.infer<typeof conversationQuickReplyListSchema>;

export interface QuickReplyContext {
  customerName: string | null;
  /** The viewer holds `customer.phone.full` for this customer (invariant 7). */
  phoneFull: boolean;
  /** Already formatted for display; always null until S4 brings appointments. */
  appointmentLabel: string | null;
}
export interface RenderedQuickReply {
  text: string;
  missing: QuickReplyVariable[];
  tooLong: boolean;
}

// One pass with a callback: a substituted value is never scanned again. Case-sensitive, exact
// braces; any other `{...}` stays as written.
const VARIABLE = /\{(ten_khach|gio_hen)\}/g;

/**
 * Fills `{ten_khach}` (phone numbers in the name masked unless `phoneFull`) and `{gio_hen}`. An
 * absent value renders as '' and is listed once in `missing`, in order of first appearance. A
 * result over SEND_TEXT_MAX code points returns the unrendered body with `tooLong` (never cut).
 */
export function renderQuickReply(body: string, ctx: QuickReplyContext): RenderedQuickReply {
  const missing: QuickReplyVariable[] = [];
  const name =
    ctx.customerName === null || ctx.customerName.trim() === ''
      ? null
      : ctx.phoneFull
        ? ctx.customerName
        : maskPhonesInText(ctx.customerName);
  const values: Record<QuickReplyVariable, string | null> = {
    ten_khach: name,
    gio_hen: ctx.appointmentLabel,
  };
  const out = body.replace(VARIABLE, (_match, variable: QuickReplyVariable) => {
    const value = values[variable];
    if (value !== null) return value;
    if (!missing.includes(variable)) missing.push(variable);
    return '';
  });
  if (codePoints(out) > SEND_TEXT_MAX) return { text: body, missing, tooLong: true };
  return { text: out, missing, tooLong: false };
}
