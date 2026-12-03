import { supplierCreateSchema } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';

export interface SupplierForm {
  name: string;
  contactName: string;
  phoneE164: string;
  email: string;
  note: string;
}

export type SupplierFormField = keyof SupplierForm;
export type SupplierFormErrors = Partial<Record<SupplierFormField, SupplierFormField>>;

export function maskSupplierPhone(phone: string | null): string {
  if (!phone) return '—';
  if (phone.length <= 7) return `${phone.slice(0, 2)}•••`;
  return `${phone.slice(0, 3)}${'•'.repeat(Math.max(phone.length - 6, 1))}${phone.slice(-3)}`;
}

export function toSupplierCreateBody(
  form: SupplierForm,
): components['schemas']['CreateSupplierBodyDto'] {
  const body: components['schemas']['CreateSupplierBodyDto'] = { name: form.name.trim() };
  const contactName = form.contactName.trim();
  const phoneE164 = form.phoneE164.trim();
  const email = form.email.trim();
  const note = form.note.trim();
  if (contactName) body.contactName = contactName;
  if (phoneE164) body.phoneE164 = phoneE164;
  if (email) body.email = email;
  if (note) body.note = note;
  return body;
}

export function toSupplierUpdateBody(
  form: SupplierForm,
  expectedVersion: number,
): components['schemas']['UpdateSupplierBodyDto'] {
  return {
    expectedVersion,
    name: form.name.trim(),
    contactName: form.contactName.trim() || null,
    phoneE164: form.phoneE164.trim() || null,
    email: form.email.trim() || null,
    note: form.note.trim() || null,
  };
}

export function validateSupplierForm(form: SupplierForm): SupplierFormErrors {
  const result = supplierCreateSchema.safeParse(toSupplierCreateBody(form));
  const errors: SupplierFormErrors = {};
  if (result.success) return errors;
  for (const issue of result.error.issues) {
    const field = issue.path[0];
    if (
      field === 'name' ||
      field === 'contactName' ||
      field === 'phoneE164' ||
      field === 'email' ||
      field === 'note'
    ) {
      errors[field] = field;
    }
  }
  return errors;
}
