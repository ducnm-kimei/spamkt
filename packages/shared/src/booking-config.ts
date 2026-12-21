// S4-05b; US-BKG-01…03; erd.md §14 (migrations 0052, 0053, 0059); CLAUDE.md invariant 1.
// Booking configuration contracts: services, per-branch services, resources, branch booking
// settings (opening hours + closures share branch_booking_settings.version) and staff skills.
// Every bound mirrors a DB CHECK so an accepted body never fails one. Written with
// booking.settings (the API checks the permission and its scope).
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { parseHm } from './booking-time.ts';
import type { ErrorCode } from './errors.ts';

export const BOOKING_SERVICE_MAX = 300;
export const BOOKING_RESOURCE_MAX_PER_BRANCH = 100;
export const BOOKING_CLOSURES_MAX = 200;
export const BOOKING_OPENING_INTERVALS_PER_DAY = 2;
export const SHIFT_COVERAGE_WINDOW_DAYS = 14;
export const BOOKING_RESOURCE_KIND_CODES = ['room', 'bed', 'machine'] as const;
export const BOOKING_CONFIG_STATUS_CODES = ['active', 'archived'] as const;
export const BOOKING_PERFORMER_STATUSES = ['active', 'inactive'] as const;
export const BOOKING_SLOT_STEPS = [5, 10, 15, 30, 60] as const;

/** Business error codes of the booking configuration (errors.ts: modules own their codes). */
export const BOOKING_CONFIG_ERROR_CODES = {
  /** 400: template text contains a character PostgreSQL JSONB cannot store. */
  TEMPLATE_INVALID_CHARACTER: 'TEMPLATE_INVALID_CHARACTER',
  /** 400: the public booking page requires a configured consent version. */
  CONSENT_VERSION_REQUIRED: 'CONSENT_VERSION_REQUIRED',
  /** 409 create/restore: the tenant already has BOOKING_SERVICE_MAX active services. */
  SERVICE_LIMIT_REACHED: 'SERVICE_LIMIT_REACHED',
  /** 409: an active service with the same name (any case) exists. */
  SERVICE_NAME_TAKEN: 'SERVICE_NAME_TAKEN',
  /** 409: the service is archived (enable at a branch, add as a skill). */
  SERVICE_ARCHIVED: 'SERVICE_ARCHIVED',
  /** 422: a referenced service id is not a service of the tenant. */
  SERVICE_NOT_FOUND: 'SERVICE_NOT_FOUND',
  /** 409 create/restore: the branch already has BOOKING_RESOURCE_MAX_PER_BRANCH active resources. */
  RESOURCE_LIMIT_REACHED: 'RESOURCE_LIMIT_REACHED',
  /** 409: an active resource of the branch with the same name (any case) exists. */
  RESOURCE_NAME_TAKEN: 'RESOURCE_NAME_TAKEN',
  /** 409 archive / kind change: future appointments or live holds still use the resource. */
  RESOURCE_IN_USE: 'RESOURCE_IN_USE',
  /** 409: two opening-hour ranges of one weekday overlap (DB 23P01). */
  OPENING_HOURS_OVERLAP: 'OPENING_HOURS_OVERLAP',
  /** 422 skills: the user is unknown, not active or has no role at the branch (not told apart). */
  PERFORMER_NOT_ELIGIBLE: 'PERFORMER_NOT_ELIGIBLE',
  /** 422 skills: a doctor-only service for a performer who is not a doctor. */
  PERFORMER_NOT_QUALIFIED: 'PERFORMER_NOT_QUALIFIED',
  /** 422 image: the uploaded bytes are not an accepted image (type, size, 600 x 400 minimum). */
  SERVICE_IMAGE_INVALID: 'SERVICE_IMAGE_INVALID',
  /** 409 image: nothing was uploaded under the given upload key. */
  SERVICE_IMAGE_NOT_UPLOADED: 'SERVICE_IMAGE_NOT_UPLOADED',
  /** 409 edit: the row changed since the caller read it. */
  VERSION_CONFLICT: 'VERSION_CONFLICT',
} as const satisfies Record<string, ErrorCode>;
export type BookingConfigErrorCode =
  (typeof BOOKING_CONFIG_ERROR_CODES)[keyof typeof BOOKING_CONFIG_ERROR_CODES];

const codePoints = (s: string) => [...s].length;
const wellFormed = (s: string) => !s.includes('\u0000') && isWellFormedText(s);
/** Trimmed text of min..max code points, no NUL, no lone surrogate. */
const trimmed = (min: number, max: number) =>
  z
    .string()
    .refine(wellFormed, 'NUL or lone surrogate')
    .transform((s) => s.trim())
    .refine((s) => codePoints(s) >= min && codePoints(s) <= max, `not ${min}-${max} chars`);
const outText = (min: number, max: number) =>
  z.string().refine((s) => codePoints(s) >= min && codePoints(s) <= max);

const uuid = z.uuid().transform((id) => id.toLowerCase());
// version columns are int4 (migration 0059): a larger value would fail the query (22003 -> 500).
const version = z.int32().min(1);
const durationMinutes = z
  .int()
  .min(5)
  .max(600)
  .refine((n) => n % 5 === 0, 'multiple of 5');
const cleanupMinutes = z.int().min(0).max(120);
const priceVnd = z.int32().min(0);
const sortOrder = z.int32();
const resourceKind = z.enum(BOOKING_RESOURCE_KIND_CODES);
const configStatus = z.enum(BOOKING_CONFIG_STATUS_CODES);
const nonEmptyPatch = (b: object) => Object.keys(b).some((k) => k !== 'version');

// ===== Services (tenant catalogue, needs booking.settings `all`).
const serviceName = trimmed(1, 120);
const serviceCategory = trimmed(1, 60).nullable();
const serviceDescription = trimmed(0, 500).nullable();

export const serviceCreateSchema = z.strictObject({
  name: serviceName,
  category: serviceCategory.optional(),
  description: serviceDescription.optional(),
  durationMinutes,
  cleanupMinutes: cleanupMinutes.optional(),
  priceVnd: priceVnd.nullable().optional(),
  requiresDoctor: z.boolean().optional(),
  resourceKind: resourceKind.nullable().optional(),
  sortOrder: sortOrder.optional(),
});
export type ServiceCreateBody = z.input<typeof serviceCreateSchema>;

/** Optimistic `version`; archiving is reversible (status: 'active' restores, cap re-checked). */
export const serviceUpdateSchema = z
  .strictObject({
    version,
    name: serviceName.optional(),
    category: serviceCategory.optional(),
    description: serviceDescription.optional(),
    durationMinutes: durationMinutes.optional(),
    cleanupMinutes: cleanupMinutes.optional(),
    priceVnd: priceVnd.nullable().optional(),
    requiresDoctor: z.boolean().optional(),
    resourceKind: resourceKind.nullable().optional(),
    sortOrder: sortOrder.optional(),
    status: configStatus.optional(),
  })
  .refine(nonEmptyPatch, 'one field required');
export type ServiceUpdateBody = z.input<typeof serviceUpdateSchema>;

/** Service image (S28-02): attach an uploaded key, or remove the image; both lock on `version`. */
export const serviceImageAssociateSchema = z.strictObject({
  uploadKey: z.string().max(200),
  version,
});
export const serviceImageRemoveSchema = z.strictObject({ version });

export const serviceSchema = z.strictObject({
  id: z.uuid(),
  name: outText(1, 120),
  category: outText(1, 60).nullable(),
  description: outText(0, 500).nullable(),
  durationMinutes,
  cleanupMinutes,
  priceVnd: priceVnd.nullable(),
  requiresDoctor: z.boolean(),
  resourceKind: resourceKind.nullable(),
  sortOrder,
  /** Signed read URL of the image (S28-02); null without an image or without storage. Never the key. */
  imageUrl: z.url().nullable(),
  hasImage: z.boolean(),
  status: configStatus,
  version,
  updatedAt: z.iso.datetime(),
});
export type BookingService = z.infer<typeof serviceSchema>;

// ===== Per-branch service. No row = not offered; null override = the service's own value.
// No version: PUT replaces the row, last write wins (audited).
export const branchServiceUpsertSchema = z.strictObject({
  enabled: z.boolean(),
  durationMinutes: durationMinutes.nullable().optional(),
  cleanupMinutes: cleanupMinutes.nullable().optional(),
});
export type BranchServiceUpsertBody = z.input<typeof branchServiceUpsertSchema>;

export const branchServiceSchema = z.strictObject({
  serviceId: z.uuid(),
  enabled: z.boolean(),
  durationMinutes: durationMinutes.nullable(),
  cleanupMinutes: cleanupMinutes.nullable(),
});
export type BranchService = z.infer<typeof branchServiceSchema>;

// ===== Resources (rooms, beds, machines) of one branch.
const resourceName = trimmed(1, 100);
const capacity = z.int().min(1).max(20);

export const resourceCreateSchema = z.strictObject({
  name: resourceName,
  kind: resourceKind,
  capacity: capacity.optional(),
});
export type ResourceCreateBody = z.input<typeof resourceCreateSchema>;

/** S16-09a: name prefix of a resource made by the bulk count endpoint ("Phòng 1"). */
export const BOOKING_RESOURCE_DEFAULT_NAMES = {
  room: 'Phòng',
  bed: 'Giường',
  machine: 'Máy',
} as const satisfies Record<(typeof BOOKING_RESOURCE_KIND_CODES)[number], string>;

const resourceCount = z.int().min(0).max(100);
export const resourceBulkSchema = z.strictObject({
  counts: z
    .strictObject({
      room: resourceCount.optional(),
      bed: resourceCount.optional(),
      machine: resourceCount.optional(),
    })
    .refine((c) => Object.values(c).some((n) => n !== undefined), 'one kind required'),
});
export type ResourceBulkBody = z.input<typeof resourceBulkSchema>;

export const resourceUpdateSchema = z
  .strictObject({
    version,
    name: resourceName.optional(),
    kind: resourceKind.optional(),
    capacity: capacity.optional(),
    status: configStatus.optional(),
  })
  .refine(nonEmptyPatch, 'one field required');
export type ResourceUpdateBody = z.input<typeof resourceUpdateSchema>;

export const resourceSchema = z.strictObject({
  id: z.uuid(),
  branchId: z.uuid(),
  name: outText(1, 100),
  kind: resourceKind,
  capacity,
  status: configStatus,
  version,
});
export type BookingResource = z.infer<typeof resourceSchema>;

// ===== Branch booking settings, opening hours and closures (one version, one PUT).
/** parseHm without throwing: NaN for anything but 'HH:MM' 00:00-23:59 (so '24:00' is refused). */
function hmMinutes(text: string): number {
  try {
    return parseHm(text);
  } catch {
    return Number.NaN;
  }
}
const hm = z.string().refine((s) => !Number.isNaN(hmMinutes(s)), 'HH:MM, 00:00-23:59');
const openingInterval = z
  .strictObject({ weekday: z.int().min(1).max(7), opensAt: hm, closesAt: hm })
  .refine((i) => hmMinutes(i.opensAt) < hmMinutes(i.closesAt), 'opensAt before closesAt');

/** At most BOOKING_OPENING_INTERVALS_PER_DAY ranges per weekday, none overlapping (touching is fine). */
function openingHoursValid(list: readonly z.infer<typeof openingInterval>[]): boolean {
  const byDay = new Map<number, [number, number][]>();
  for (const i of list) {
    const day = byDay.get(i.weekday) ?? [];
    day.push([hmMinutes(i.opensAt), hmMinutes(i.closesAt)]);
    byDay.set(i.weekday, day);
  }
  for (const ranges of byDay.values()) {
    if (ranges.length > BOOKING_OPENING_INTERVALS_PER_DAY) return false;
    ranges.sort((a, b) => a[0] - b[0]);
    for (let k = 1; k < ranges.length; k++) if (ranges[k]![0] < ranges[k - 1]![1]) return false;
  }
  return true;
}
const openingHours = z
  .array(openingInterval)
  .max(7 * BOOKING_OPENING_INTERVALS_PER_DAY)
  .refine(openingHoursValid, 'over the per-day limit or overlapping');

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A calendar date 'YYYY-MM-DD' that exists (no 2027-02-29). */
function isIsoDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}
const closureDate = z.string().refine(isIsoDate, 'YYYY-MM-DD');
const closure = z.strictObject({ date: closureDate, reason: trimmed(0, 200).nullable() });
const closures = z
  .array(closure)
  .max(BOOKING_CLOSURES_MAX)
  .refine((list) => new Set(list.map((c) => c.date)).size === list.length, 'duplicate date');

const minLeadMinutes = z.int().min(0).max(10080);
const maxAdvanceDays = z.int().min(1).max(90);
const slotStepMinutes = z
  .int()
  .refine((n) => (BOOKING_SLOT_STEPS as readonly number[]).includes(n), 'slot step');
const leadWithinAdvance = (b: { minLeadMinutes: number; maxAdvanceDays: number }) =>
  b.minLeadMinutes < b.maxAdvanceDays * 1440;

/**
 * Replaces the branch's settings, opening hours and closures. `version` 0 = the branch has no
 * settings row yet (defaults shown); auto-approve is not settable (US-BKG-18, DB CHECK).
 */
export const branchBookingSettingsPutSchema = z
  .strictObject({
    version: z.int32().min(0),
    minLeadMinutes,
    maxAdvanceDays,
    slotStepMinutes,
    useShifts: z.boolean().optional(),
    openingHours,
    closures,
  })
  .refine(leadWithinAdvance, 'minLeadMinutes must be below maxAdvanceDays days');
export type BranchBookingSettingsPutBody = z.input<typeof branchBookingSettingsPutSchema>;

export const branchBookingSettingsSchema = z.strictObject({
  branchId: z.uuid(),
  version: z.int32().min(0),
  minLeadMinutes,
  maxAdvanceDays,
  slotStepMinutes,
  useShifts: z.boolean(),
  openingHours,
  closures: z
    .array(z.strictObject({ date: closureDate, reason: outText(0, 200).nullable() }))
    .max(BOOKING_CLOSURES_MAX),
});
export type BranchBookingSettings = z.infer<typeof branchBookingSettingsSchema>;

export const shiftCoverageSchema = z.strictObject({
  windowDays: z.literal(SHIFT_COVERAGE_WINDOW_DAYS),
  from: closureDate,
  activePerformers: z.int().min(0),
  performersWithoutShift: z.int().min(0),
  uncoveredDays: z
    .array(z.strictObject({ date: closureDate, missing: z.int().min(1) }))
    .max(SHIFT_COVERAGE_WINDOW_DAYS),
});
export type ShiftCoverage = z.infer<typeof shiftCoverageSchema>;

// ===== Staff skills of one performer at one branch (PUT replaces the list, last write wins).
const serviceIds = z
  .array(uuid)
  .max(BOOKING_SERVICE_MAX)
  .refine((ids) => new Set(ids).size === ids.length, 'duplicate service id');
const performerStatus = z.enum(BOOKING_PERFORMER_STATUSES);

export const staffSkillsPutSchema = z.strictObject({
  isDoctor: z.boolean(),
  status: performerStatus,
  serviceIds,
});
export type StaffSkillsPutBody = z.input<typeof staffSkillsPutSchema>;

export const staffSkillsEntrySchema = z.strictObject({
  userId: z.uuid(),
  isDoctor: z.boolean(),
  status: performerStatus,
  serviceIds: z.array(z.uuid()).max(BOOKING_SERVICE_MAX),
});
export type StaffSkillsEntry = z.infer<typeof staffSkillsEntrySchema>;
