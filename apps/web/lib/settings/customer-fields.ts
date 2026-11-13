// S3-18l; US-CUS-03; brainstorm §3.16; invariants 2, 7: pure helpers and calls (only through
// session.api()) of the custom field settings. The API checks tenant.settings on every write.
import {
  CUSTOMER_FIELD_KEY_PATTERN,
  CUSTOMER_FIELD_OPTIONS_MAX,
  CUSTOMER_SETTINGS_ERROR_CODES,
} from '@spamkt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, unwrap } from '../api/client';
import { useAuthSession } from '../auth/auth-provider';
import type { components } from '../api/schema';

const FIELD_KEY_MAX = 40;

/** A key suggested from a label: no accents ("đ" included), lower case, `_` between runs of other
 * characters, starting with a letter (else `f_`), at most 40 characters; '' when none fits. */
export function fieldKeyFromLabel(label: string): string {
  const plain = label
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (plain === '') return '';
  const key = (/^[a-z]/.test(plain) ? plain : `f_${plain}`)
    .slice(0, FIELD_KEY_MAX)
    .replace(/_+$/, '');
  return CUSTOMER_FIELD_KEY_PATTERN.test(key) ? key : '';
}

/** One option per line: trimmed, blank and repeated lines dropped, at most 50. */
export function parseOptions(text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  return [...new Set(lines.filter((line) => line !== ''))].slice(0, CUSTOMER_FIELD_OPTIONS_MAX);
}

export type CustomerFieldErrorKey =
  'FIELD_KEY_TAKEN' | 'FIELD_LIMIT_REACHED' | 'VERSION_CONFLICT' | 'generic';

export function customerFieldErrorKey(error: unknown): CustomerFieldErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case CUSTOMER_SETTINGS_ERROR_CODES.FIELD_KEY_TAKEN:
      return 'FIELD_KEY_TAKEN';
    case CUSTOMER_SETTINGS_ERROR_CODES.FIELD_LIMIT_REACHED:
      return 'FIELD_LIMIT_REACHED';
    case CUSTOMER_SETTINGS_ERROR_CODES.VERSION_CONFLICT:
      return 'VERSION_CONFLICT';
    default:
      return 'generic';
  }
}

const FIELD_DEFS_KEY = ['customers', 'field-defs'] as const;

export function useCreateCustomerField() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: components['schemas']['CreateCustomerFieldBodyDto']) =>
      unwrap(session.api().POST('/customer-fields', { body })),
    onSuccess: () => client.invalidateQueries({ queryKey: FIELD_DEFS_KEY }),
  });
}

export function useUpdateCustomerField() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...body
    }: components['schemas']['UpdateCustomerFieldBodyDto'] & { id: string }) =>
      unwrap(session.api().PATCH('/customer-fields/{id}', { params: { path: { id } }, body })),
    onSuccess: () => client.invalidateQueries({ queryKey: FIELD_DEFS_KEY }),
  });
}
