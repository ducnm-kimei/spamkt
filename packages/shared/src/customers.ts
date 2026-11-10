// S3-10a; US-CUS-01/04: list phones are always masked, independent of full-phone permission.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';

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
  tags: z.array(customerTagRefSchema).max(100),
  primaryBranch: z.strictObject({ id: z.uuid(), name: z.string() }),
  source: z.enum(CUSTOMER_SOURCES),
  tier: z.enum(CUSTOMER_TIERS),
  stage: z.enum(CUSTOMER_STAGES),
  createdAt: z.iso.datetime(),
  saleAssignees: z.array(z.strictObject({ userId: z.uuid(), name: z.string() })).max(20),
});
export type CustomerListItem = z.infer<typeof customerListItemSchema>;
export const customerListSchema = z.strictObject({
  items: z.array(customerListItemSchema).max(CUSTOMER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
export type CustomerList = z.infer<typeof customerListSchema>;
