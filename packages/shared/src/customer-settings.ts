// S3-10c; US-CUS-03; permissions.md §7.1 item 2h; brainstorm §3 items 8-10; CLAUDE.md invariant 7.
// The tag catalogue, custom field definitions and the pure check of custom field values. Read with
// customer.view, written with tenant.settings (the API checks). A rejected value or key is never
// returned, logged or audited: the check answers only { ok: false }.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { CUSTOMER_TAG_COLORS } from './customers.ts';
import type { ErrorCode } from './errors.ts';

export const CUSTOMER_TAG_MAX = 100;
export const CUSTOMER_FIELD_MAX = 30;
export const CUSTOMER_FIELD_TYPES = ['text', 'number', 'date', 'select', 'boolean'] as const;
export type CustomerFieldType = (typeof CUSTOMER_FIELD_TYPES)[number];
export const CUSTOMER_FIELD_TEXT_MAX = 500;
export const CUSTOMER_FIELD_OPTIONS_MAX = 50;
export const CUSTOMER_FIELD_NUMBER_ABS_MAX = 1e12;
export const CUSTOMER_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;

/** Business error codes of the customer settings (errors.ts: modules own their codes). */
export const CUSTOMER_SETTINGS_ERROR_CODES = {
  /** 409 create: the tenant already has CUSTOMER_TAG_MAX tags (archived ones count). */
  TAG_LIMIT_REACHED: 'TAG_LIMIT_REACHED',
  /** 409 create/edit: a tag with the same name (any case) exists, archived or not. */
  TAG_NAME_TAKEN: 'TAG_NAME_TAKEN',
  /** 409 attach: the tag is archived (detaching still works). */
  TAG_ARCHIVED: 'TAG_ARCHIVED',
  /** 409 create: the tenant already has CUSTOMER_FIELD_MAX field definitions. */
  FIELD_LIMIT_REACHED: 'FIELD_LIMIT_REACHED',
  /** 409 create: the key is already used by a definition of this tenant. */
  FIELD_KEY_TAKEN: 'FIELD_KEY_TAKEN',
  /** 400: a custom field value does not match its definition (never echoed). */
  CUSTOM_FIELD_INVALID: 'CUSTOM_FIELD_INVALID',
  /** 409 edit: the definition changed since the caller read it. */
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const satisfies Record<string, ErrorCode>;
export type CustomerSettingsErrorCode =
  (typeof CUSTOMER_SETTINGS_ERROR_CODES)[keyof typeof CUSTOMER_SETTINGS_ERROR_CODES];

const codePoints = (s: string) => [...s].length;
const wellFormed = (s: string) => !s.includes('\u0000') && isWellFormedText(s);
/** Trimmed text of 1..max code points, no NUL, no lone surrogate. */
const trimmed = (max: number) =>
  z
    .string()
    .refine(wellFormed, 'NUL or lone surrogate')
    .transform((s) => s.trim())
    .refine((s) => codePoints(s) >= 1 && codePoints(s) <= max, `blank or over ${max} chars`);

const fieldKey = z.string().regex(CUSTOMER_FIELD_KEY_PATTERN);
const tagName = trimmed(40);
const tagColor = z.enum(CUSTOMER_TAG_COLORS);
const fieldLabel = trimmed(60);
const fieldType = z.enum(CUSTOMER_FIELD_TYPES);
const options = z
  .array(trimmed(60))
  .min(1)
  .max(CUSTOMER_FIELD_OPTIONS_MAX)
  .refine((list) => new Set(list).size === list.length, 'duplicate option');
const sortOrder = z.int().min(0).max(1000);

export const customerTagDefSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().refine((s) => codePoints(s) >= 1 && codePoints(s) <= 40),
  color: tagColor,
  archived: z.boolean(),
  updatedAt: z.iso.datetime(),
});
export type CustomerTagDef = z.infer<typeof customerTagDefSchema>;
export const customerTagDefListSchema = z.strictObject({
  items: z.array(customerTagDefSchema).max(CUSTOMER_TAG_MAX),
});
export type CustomerTagDefList = z.infer<typeof customerTagDefListSchema>;
export const createCustomerTagBodySchema = z.strictObject({ name: tagName, color: tagColor });
export type CreateCustomerTagBody = z.input<typeof createCustomerTagBodySchema>;
/** Archiving is reversible (archived: false restores). */
export const updateCustomerTagBodySchema = z
  .strictObject({
    name: tagName.optional(),
    color: tagColor.optional(),
    archived: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'one field required');
export type UpdateCustomerTagBody = z.input<typeof updateCustomerTagBodySchema>;

export const customerFieldDefSchema = z.strictObject({
  id: z.uuid(),
  key: fieldKey,
  label: z.string().min(1),
  type: fieldType,
  options: z.array(z.string()).max(CUSTOMER_FIELD_OPTIONS_MAX).nullable(),
  sortOrder,
  archived: z.boolean(),
  version: z.int().min(1),
});
export type CustomerFieldDef = z.infer<typeof customerFieldDefSchema>;
export const customerFieldDefListSchema = z.strictObject({
  items: z.array(customerFieldDefSchema).max(CUSTOMER_FIELD_MAX),
});
export type CustomerFieldDefList = z.infer<typeof customerFieldDefListSchema>;
/** `options` is required for `select` and refused for every other type; key and type never change. */
export const createCustomerFieldBodySchema = z
  .strictObject({
    key: fieldKey,
    label: fieldLabel,
    type: fieldType,
    options: options.optional(),
    sortOrder: sortOrder.optional(),
  })
  .refine((b) => (b.type === 'select') === (b.options !== undefined), 'options iff select');
export type CreateCustomerFieldBody = z.input<typeof createCustomerFieldBodySchema>;
/** Optimistic `version`; `options` only for a select definition (the API checks the type). */
export const updateCustomerFieldBodySchema = z
  .strictObject({
    version: z.int().min(1),
    label: fieldLabel.optional(),
    options: options.optional(),
    sortOrder: sortOrder.optional(),
    archived: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).some((k) => k !== 'version'), 'one field required');
export type UpdateCustomerFieldBody = z.input<typeof updateCustomerFieldBodySchema>;

/** Input shape of custom field values (PATCH /customers/:id, S3-10d): null removes a key. */
export const customFieldValuesSchema = z
  .record(fieldKey, z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .refine((values) => Object.keys(values).length <= CUSTOMER_FIELD_MAX, 'too many keys');
export type CustomFieldValues = z.infer<typeof customFieldValuesSchema>;

export interface CustomFieldDefinition {
  readonly key: string;
  readonly type: CustomerFieldType;
  readonly options: readonly string[] | null;
  readonly archived: boolean;
}
export type CustomFieldCheck =
  { ok: true; set: Record<string, string | number | boolean>; unset: string[] } | { ok: false };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
function validDate(value: string): boolean {
  const match = DATE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  if (year < 1900 || year > 2100) return false;
  const at = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}
/** The stored value of `value` for `def`, or undefined when it does not match. */
function storedValue(
  def: CustomFieldDefinition,
  value: unknown,
): string | number | boolean | undefined {
  switch (def.type) {
    case 'text': {
      if (typeof value !== 'string' || !wellFormed(value)) return undefined;
      const text = value.trim();
      const n = codePoints(text);
      return n >= 1 && n <= CUSTOMER_FIELD_TEXT_MAX ? text : undefined;
    }
    case 'number':
      return typeof value === 'number' &&
        Number.isFinite(value) &&
        Math.abs(value) <= CUSTOMER_FIELD_NUMBER_ABS_MAX
        ? value
        : undefined;
    case 'date':
      return typeof value === 'string' && validDate(value) ? value : undefined;
    case 'select':
      return typeof value === 'string' && (def.options ?? []).includes(value) ? value : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    default:
      return undefined;
  }
}

/**
 * Checks the keys of `input` against the tenant's definitions: only keys of a definition that is
 * not archived (even for null), at most CUSTOMER_FIELD_MAX keys; null unsets the key. Stored
 * values of keys not in `input` are not checked. Any miss: `{ ok: false }`, nothing else.
 */
export function validateCustomFieldValues(
  defs: readonly CustomFieldDefinition[],
  input: Record<string, unknown>,
): CustomFieldCheck {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false };
  const entries = Object.entries(input);
  if (entries.length > CUSTOMER_FIELD_MAX) return { ok: false };
  const set: Record<string, string | number | boolean> = {};
  const unset: string[] = [];
  for (const [key, value] of entries) {
    const def = defs.find((d) => d.key === key);
    if (def === undefined || def.archived || !CUSTOMER_FIELD_KEY_PATTERN.test(key)) {
      return { ok: false };
    }
    if (value === null) {
      unset.push(key);
      continue;
    }
    const stored = storedValue(def, value);
    if (stored === undefined) return { ok: false };
    set[key] = stored;
  }
  return { ok: true, set, unset };
}
