export type StepId =
  | 'booking-setup-hours'
  | 'booking-setup-services'
  | 'booking-setup-resources'
  | 'booking-setup-skills'
  | 'booking-setup-enable';

export const STEP_IDS: readonly StepId[] = [
  'booking-setup-hours',
  'booking-setup-services',
  'booking-setup-resources',
  'booking-setup-skills',
  'booking-setup-enable',
];

const itemSteps: Record<string, StepId> = {
  no_opening_hours: 'booking-setup-hours',
  no_service: 'booking-setup-services',
  no_resource: 'booking-setup-resources',
  no_doctor: 'booking-setup-skills',
  no_performer: 'booking-setup-skills',
};

export function stepIdForItemCode(code: string): StepId | null {
  return itemSteps[code] ?? null;
}

export function stepStatus(
  stepId: StepId,
  items: readonly { code: string }[] | undefined,
): 'missing' | 'done' | null {
  if (!items || stepId === 'booking-setup-enable') return null;
  return items.some((item) => stepIdForItemCode(item.code) === stepId) ? 'missing' : 'done';
}

export function stepFromHash(hash: string, available: readonly StepId[]): StepId | null {
  if (!hash.startsWith('#booking-setup-')) return null;
  const id = hash.slice(1) as StepId;
  return available.includes(id) ? id : null;
}
