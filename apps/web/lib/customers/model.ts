// S3-18b; US-CUS-01; brainstorm §3.3; invariants 2, 3: pure helpers of the customer screens. The
// branch list only decides what the add dialog offers; the API checks the scope again on every write.
import type { CustomerFieldDef, Permission } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';
import type { Me } from '../auth/use-me';

export type BranchOption = Me['branches'][number];

/** The branches of `me` where `permission` reaches (display only). `all`, `assigned` and `own` reach
 * every branch of `me.branches` (S3-10d: the server decides per record); a branch list reaches
 * exactly those branches; a missing or empty scope reaches none. */
export function editBranchOptions(
  me: Pick<Me, 'branches' | 'permissions'>,
  permission: Permission,
): BranchOption[] {
  const scope = me.permissions[permission];
  if (scope === undefined) return [];
  if (scope.all || scope.assigned || scope.own) return [...me.branches];
  return me.branches.filter((branch) => scope.branchIds.includes(branch.id));
}

// S3-18d; US-CUS-02, US-CUS-03; brainstorm §3.6; invariants 2, 7: the pure edit helpers. A custom
// value that fails is reported as a failure only, never echoed (it may be personal data).
type Detail = components['schemas']['CustomerDetailDto'];
type PatchBody = components['schemas']['UpdateCustomerBodyDto'];
type CustomValue = string | number | boolean;

export interface ProfileDraft {
  fullName: string;
  /** Nullable staff-entered code; blank clears it. */
  customerCode?: string;
  birthDate: string;
  gender: Detail['gender'];
  address: string;
  tier: Detail['tier'];
  stage: Detail['stage'];
  /** Typed values by key; `null` clears the key. Only keys the user may change belong here. */
  customFields: Record<string, CustomValue | null>;
}

export const CUSTOM_TEXT_MAX = 500;
const DECIMAL = /^-?\d+(\.\d+)?$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The body of `PATCH /customers/{id}`: `version` plus the keys that changed; `null` = nothing. */
export function profilePatch(profile: Detail, draft: ProfileDraft): PatchBody | null {
  const body: PatchBody = { version: profile.version };
  let changed = false;
  const fullName = draft.fullName.trim();
  if (fullName !== '' && fullName !== (profile.fullName ?? '')) {
    body.fullName = fullName;
    changed = true;
  }
  const customerCode = (draft.customerCode ?? '').trim();
  if (customerCode !== (profile.customerCode ?? '')) {
    body.customerCode = customerCode === '' ? null : customerCode;
    changed = true;
  }
  const birthDate = draft.birthDate.trim();
  if (birthDate !== (profile.birthDate?.slice(0, 10) ?? '')) {
    body.birthDate = birthDate === '' ? null : birthDate;
    changed = true;
  }
  if (draft.gender !== profile.gender) {
    body.gender = draft.gender;
    changed = true;
  }
  const address = draft.address.trim();
  if (address !== (profile.address ?? '')) {
    body.address = address === '' ? null : address;
    changed = true;
  }
  if (draft.tier !== profile.tier) {
    body.tier = draft.tier;
    changed = true;
  }
  if (draft.stage !== profile.stage) {
    body.stage = draft.stage;
    changed = true;
  }
  const custom: Record<string, CustomValue | null> = {};
  for (const [key, next] of Object.entries(draft.customFields)) {
    if (next !== (profile.customFields[key] ?? null)) custom[key] = next;
  }
  if (Object.keys(custom).length > 0) {
    body.customFields = custom;
    changed = true;
  }
  return changed ? body : null;
}

export type CustomValueResult = { ok: true; value: CustomValue | null } | { ok: false };

/** Typed value of what was entered for `def`; blank clears (`null`); anything off the type fails. */
export function customFieldValue(
  def: Pick<CustomerFieldDef, 'type' | 'options'>,
  raw: string,
): CustomValueResult {
  const text = raw.trim();
  if (def.type === 'boolean') {
    if (text === '') return { ok: true, value: null };
    return text === 'true' || text === 'false'
      ? { ok: true, value: text === 'true' }
      : { ok: false };
  }
  if (text === '') return { ok: true, value: null };
  switch (def.type) {
    case 'number': {
      const value = DECIMAL.test(text) ? Number(text) : Number.NaN;
      return Number.isFinite(value) ? { ok: true, value } : { ok: false };
    }
    case 'date':
      return ISO_DAY.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`))
        ? { ok: true, value: text }
        : { ok: false };
    case 'select':
      return def.options?.includes(text) ? { ok: true, value: text } : { ok: false };
    default:
      return Array.from(text).length <= CUSTOM_TEXT_MAX ? { ok: true, value: text } : { ok: false };
  }
}
