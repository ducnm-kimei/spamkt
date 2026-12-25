// S6-13b: segment editor draft. Pure; client checks only help, the server still answers 400/409.
import {
  changedFilterFields,
  type CUSTOMER_GENDERS,
  CUSTOMER_LOOKUP_MAX,
  type CUSTOMER_STAGES,
  type CUSTOMER_TIERS,
  hasSegmentConditions,
  parseSegmentFilter,
  type SEGMENT_SOURCES,
  type SegmentFilter,
} from '@spamkt/shared';
import type { components } from '@/lib/api/schema';
import type { Segment, segmentScopes } from './segment';

type KeptSale = Extract<NonNullable<SegmentFilter['sale']>, { kind: 'sale' }>;

export interface SegmentDraft {
  name: string;
  branchId: string | null;
  tagIdsAny: string[];
  tagIdsNone: string[];
  tiers: (typeof CUSTOMER_TIERS)[number][];
  stages: (typeof CUSTOMER_STAGES)[number][];
  genders: (typeof CUSTOMER_GENDERS)[number][];
  sources: (typeof SEGMENT_SOURCES)[number][];
  birthMonths: number[];
  /** '' = no date. */
  createdFrom: string;
  createdTo: string;
  sale: 'any' | 'has_sale' | 'no_sale' | 'kept';
  keptSale: KeptSale | null;
  appointment: 'any' | 'never' | 'completed_between';
  apptFrom: string;
  apptTo: string;
  includeIds: string[];
  excludeIds: string[];
  /** An uploaded list: it replaces every condition and cannot be changed here. */
  importId: string | null;
}

export type DraftError = 'name' | 'createdRange' | 'apptRange' | 'filter';

export function emptySegmentDraft(branchId: string | null): SegmentDraft {
  return {
    name: '',
    branchId,
    tagIdsAny: [],
    tagIdsNone: [],
    tiers: [],
    stages: [],
    genders: [],
    sources: [],
    birthMonths: [],
    createdFrom: '',
    createdTo: '',
    sale: 'any',
    keptSale: null,
    appointment: 'any',
    apptFrom: '',
    apptTo: '',
    includeIds: [],
    excludeIds: [],
    importId: null,
  };
}

export function defaultSegmentBranch(scopes: ReturnType<typeof segmentScopes>): string | null {
  if (scopes.tenantWide) return null;
  return scopes.branches[0]?.id ?? null;
}

/** Adds or removes `value`; the result follows `order` (values outside it go last). */
export function toggleValue<T>(list: readonly T[], value: T, order: readonly T[]): T[] {
  const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  const rank = (v: T) => {
    const i = order.indexOf(v);
    return i === -1 ? order.length : i;
  };
  return next.sort((a, b) => rank(a) - rank(b));
}

export function filterFromDraft(d: SegmentDraft): SegmentFilter {
  if (d.importId !== null)
    return {
      importId: d.importId,
      ...(d.excludeIds.length > 0 ? { excludeCustomerIds: d.excludeIds } : {}),
    };
  const f: SegmentFilter = {};
  if (d.tagIdsAny.length > 0) f.tagIdsAny = d.tagIdsAny;
  if (d.tagIdsNone.length > 0) f.tagIdsNone = d.tagIdsNone;
  if (d.tiers.length > 0) f.tiers = d.tiers;
  if (d.stages.length > 0) f.stages = d.stages;
  if (d.genders.length > 0) f.genders = d.genders;
  if (d.sources.length > 0) f.sources = d.sources;
  if (d.birthMonths.length > 0) f.birthMonths = d.birthMonths;
  if (d.createdFrom !== '') f.createdFrom = d.createdFrom;
  if (d.createdTo !== '') f.createdTo = d.createdTo;
  if (d.sale === 'has_sale') f.sale = { kind: 'has_sale' };
  if (d.sale === 'no_sale') f.sale = { kind: 'no_sale' };
  if (d.sale === 'kept' && d.keptSale) f.sale = d.keptSale;
  if (d.appointment === 'never') f.appointment = { kind: 'never' };
  if (d.appointment === 'completed_between') {
    f.appointment = { kind: 'completed_between', from: d.apptFrom, to: d.apptTo };
  }
  if (d.includeIds.length) f.includeCustomerIds = d.includeIds;
  if (d.excludeIds.length) f.excludeCustomerIds = d.excludeIds;
  if (d.includeIds.length && !hasSegmentConditions(f)) f.onlyIncluded = true;
  return f;
}

export const filterVersionOf = (f: SegmentFilter): 1 | 2 =>
  f.includeCustomerIds || f.excludeCustomerIds || f.onlyIncluded || f.importId ? 2 : 1;

export type PickKind = 'include' | 'exclude';

export function addPicked(d: SegmentDraft, kind: PickKind, id: string): SegmentDraft {
  if (kind === 'include') {
    if (d.includeIds.includes(id) || d.includeIds.length >= CUSTOMER_LOOKUP_MAX) return d;
    return {
      ...d,
      includeIds: [...d.includeIds, id],
      excludeIds: d.excludeIds.filter((v) => v !== id),
    };
  }
  if (d.excludeIds.includes(id) || d.excludeIds.length >= CUSTOMER_LOOKUP_MAX) return d;
  return {
    ...d,
    includeIds: d.includeIds.filter((v) => v !== id),
    excludeIds: [...d.excludeIds, id],
  };
}

export function removePicked(d: SegmentDraft, kind: PickKind, id: string): SegmentDraft {
  return kind === 'include'
    ? { ...d, includeIds: d.includeIds.filter((v) => v !== id) }
    : { ...d, excludeIds: d.excludeIds.filter((v) => v !== id) };
}

export function draftFromSegment(s: Segment): { draft: SegmentDraft; editable: boolean } {
  const base = { ...emptySegmentDraft(s.branchId), name: s.name };
  const parsed = parseSegmentFilter(s.filterVersion, s.filter);
  if (!parsed.ok) return { draft: base, editable: false };
  const f = parsed.filter;
  const draft: SegmentDraft = {
    ...base,
    tagIdsAny: f.tagIdsAny ?? [],
    tagIdsNone: f.tagIdsNone ?? [],
    tiers: f.tiers ?? [],
    stages: f.stages ?? [],
    genders: f.genders ?? [],
    sources: f.sources ?? [],
    birthMonths: f.birthMonths ?? [],
    createdFrom: f.createdFrom ?? '',
    createdTo: f.createdTo ?? '',
    includeIds: f.includeCustomerIds ?? [],
    excludeIds: f.excludeCustomerIds ?? [],
    importId: f.importId ?? null,
  };
  const { sale, appointment } = f;
  if (sale !== undefined && sale.kind === 'sale') {
    draft.sale = 'kept';
    draft.keptSale = sale;
  } else if (sale !== undefined) {
    draft.sale = sale.kind;
  }
  if (appointment !== undefined && appointment.kind === 'completed_between') {
    draft.appointment = 'completed_between';
    draft.apptFrom = appointment.from;
    draft.apptTo = appointment.to;
  } else if (appointment !== undefined) {
    draft.appointment = 'never';
  }
  return { draft, editable: true };
}

export function draftErrors(d: SegmentDraft): DraftError[] {
  const errors: DraftError[] = [];
  const length = [...d.name.trim()].length;
  if (length < 1 || length > 120) errors.push('name');
  if (d.createdFrom !== '' && d.createdTo !== '' && d.createdTo < d.createdFrom) {
    errors.push('createdRange');
  }
  if (
    d.appointment === 'completed_between' &&
    (d.apptFrom === '' || d.apptTo === '' || d.apptTo < d.apptFrom)
  ) {
    errors.push('apptRange');
  }
  const ranges = errors.includes('createdRange') || errors.includes('apptRange');
  if (!ranges) {
    const f = filterFromDraft(d);
    if (!parseSegmentFilter(filterVersionOf(f), f).ok) errors.push('filter');
  }
  return errors;
}

export function segmentCreateBody(d: SegmentDraft) {
  const filter = filterFromDraft(d);
  return {
    name: d.name.trim(),
    branchId: d.branchId,
    filterVersion: filterVersionOf(filter),
    filter,
  };
}

export function segmentPatchBody(
  s: Segment,
  d: SegmentDraft,
  editable: boolean,
): components['schemas']['PatchSegmentBodyDto'] | null {
  const body: components['schemas']['PatchSegmentBodyDto'] = { version: s.version };
  const name = d.name.trim();
  if (name !== s.name) body.name = name;
  if (editable) {
    const next = filterFromDraft(d);
    const old = parseSegmentFilter(s.filterVersion, s.filter);
    if (old.ok) {
      const sorted = (f: SegmentFilter): SegmentFilter => ({
        ...f,
        includeCustomerIds: f.includeCustomerIds && [...f.includeCustomerIds].sort(),
        excludeCustomerIds: f.excludeCustomerIds && [...f.excludeCustomerIds].sort(),
      });
      if (changedFilterFields(sorted(old.filter), sorted(next)).length > 0) {
        body.filterVersion = filterVersionOf(next);
        body.filter = next;
      }
    }
  }
  return Object.keys(body).length === 1 ? null : body;
}
