// S3-10a; US-CUS-01/04: list phones are always masked, independent of full-phone permission.
import { z } from 'zod';
import { E164_PHONE_PATTERN, isWellFormedText } from './auth.ts';
import { INBOX_CONVERSATION_STATUSES } from './inbox.ts';

export const CUSTOMER_SOURCES = ['zalo', 'manual', 'booking'] as const;
export const CUSTOMER_TIERS = ['new', 'loyal', 'vip'] as const;
export const CUSTOMER_STAGES = ['consulting', 'booked', 'in_treatment', 'dormant'] as const;
export const CUSTOMER_GENDERS = ['male', 'female', 'other', 'unknown'] as const;
export const CUSTOMER_TAG_COLORS = [
  'rose',
  'amber',
  'emerald',
  'sky',
  'violet',
  'slate',
  'orange',
  'teal',
] as const;
export const CUSTOMER_ASSIGNEE_KINDS = ['sale', 'technician', 'doctor'] as const;
export const CUSTOMER_PAGE_DEFAULT = 30;
export const CUSTOMER_PAGE_MAX = 50;
export const CUSTOMER_SEARCH_MIN = 2;
export const CUSTOMER_SEARCH_MAX = 100;
export const CUSTOMER_TAG_FILTER_MAX = 10;
const uuid = z.uuid().transform((id) => id.toLowerCase());
const q = z
  .string()
  .trim()
  .refine((s) => isWellFormedText(s) && !s.includes('\u0000'))
  .regex(/^.{2,100}$/su);
export const customerListQuerySchema = z.strictObject({
  q: q.optional(),
  tagId: z
    .union([uuid.transform((id) => [id]), z.array(uuid).max(CUSTOMER_TAG_FILTER_MAX)])
    .transform((ids) => [...new Set(ids)])
    .optional(),
  source: z.enum(CUSTOMER_SOURCES).optional(),
  tier: z.enum(CUSTOMER_TIERS).optional(),
  stage: z.enum(CUSTOMER_STAGES).optional(),
  assigneeUserId: uuid.optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(CUSTOMER_PAGE_MAX).default(CUSTOMER_PAGE_DEFAULT),
});
export type CustomerListQuery = z.infer<typeof customerListQuerySchema>;
export const customerTagRefSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(40),
  color: z.enum(CUSTOMER_TAG_COLORS),
});
export const customerListItemSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().nullable(),
  phone: z
    .string()
    .regex(/^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$/)
    .nullable(),
  tags: z.array(customerTagRefSchema),
  primaryBranch: z.strictObject({ id: z.uuid(), name: z.string() }),
  source: z.enum(CUSTOMER_SOURCES),
  tier: z.enum(CUSTOMER_TIERS),
  stage: z.enum(CUSTOMER_STAGES),
  createdAt: z.iso.datetime(),
  saleAssignees: z.array(z.strictObject({ userId: z.uuid(), name: z.string() })),
});
export type CustomerListItem = z.infer<typeof customerListItemSchema>;
export const customerListSchema = z.strictObject({
  items: z.array(customerListItemSchema).max(CUSTOMER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
export type CustomerList = z.infer<typeof customerListSchema>;

// S3-10b; US-CUS-02/04: the profile masks every phone; full numbers only from the audited reveal.
const maskedPhone = customerListItemSchema.shape.phone.unwrap();
export const customerDetailSchema = z.strictObject({
  id: z.uuid(),
  mergedFromId: z.uuid().nullable(),
  version: z.number().int().min(1),
  fullName: z.string().nullable(),
  displayName: z.string().nullable(),
  phone: maskedPhone.nullable(),
  birthDate: z.iso.date().nullable(),
  gender: z.enum(CUSTOMER_GENDERS),
  address: z.string().nullable(),
  source: z.enum(CUSTOMER_SOURCES),
  tier: z.enum(CUSTOMER_TIERS),
  stage: z.enum(CUSTOMER_STAGES),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  primaryBranch: z.strictObject({ id: z.uuid(), name: z.string() }),
  assignees: z
    .array(
      z.strictObject({ userId: z.uuid(), name: z.string(), kind: z.enum(CUSTOMER_ASSIGNEE_KINDS) }),
    )
    .max(50),
  tags: z.array(customerTagRefSchema.extend({ archived: z.boolean() })).max(100),
  customFields: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .refine((fields) => Object.keys(fields).length <= 30),
  identities: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('zalo'),
          id: z.uuid(),
          channelAccountId: z.uuid(),
          channelAccountName: z.string().nullable(),
          zaloName: z.string().nullable(),
        }),
        z.strictObject({ kind: z.literal('phone'), id: z.uuid(), phone: maskedPhone }),
      ]),
    )
    .max(50),
  conversations: z
    .array(
      z.strictObject({
        id: z.uuid(),
        branchId: z.uuid(),
        channelAccountId: z.uuid(),
        status: z.enum(INBOX_CONVERSATION_STATUSES),
        lastMessageAt: z.iso.datetime(),
      }),
    )
    .max(50),
  /** Display only: the server checks customer.edit again on every write. */
  canEdit: z.boolean(),
  /** Display only: the reveal route checks customer.phone.full again. */
  canRevealPhone: z.boolean(),
});
export type CustomerDetail = z.infer<typeof customerDetailSchema>;
export const customerPhoneRevealBodySchema = z.strictObject({});
export const customerPhoneRevealSchema = z.strictObject({
  customerId: z.uuid(),
  phones: z
    .array(z.strictObject({ identityId: z.uuid(), value: z.string().regex(E164_PHONE_PATTERN) }))
    .max(20),
});
export type CustomerPhoneReveal = z.infer<typeof customerPhoneRevealSchema>;
