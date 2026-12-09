import type { ShiftTemplate } from '@/lib/shift/templates';

export const SHIFT_DAY_TEMPLATES_MAX = 6;

type TemplateHours = Pick<ShiftTemplate, 'segments'>;
type TemplateChoice = Pick<ShiftTemplate, 'id' | 'status' | 'segments'>;

function templatesOverlap(first: TemplateHours, second: TemplateHours): boolean {
  return first.segments.some((a) =>
    second.segments.some((b) => a.startsLocal < b.endsLocal && b.startsLocal < a.endsLocal),
  );
}

export function hasTemplateOverlap(templates: readonly TemplateHours[]): boolean {
  return templates.some((template, index) =>
    templates.slice(index + 1).some((other) => templatesOverlap(template, other)),
  );
}

const firstStart = (template: TemplateHours): string =>
  template.segments.reduce(
    (first, segment) => (segment.startsLocal < first ? segment.startsLocal : first),
    '24:00',
  );

const lastEnd = (template: TemplateHours): string =>
  template.segments.reduce(
    (last, segment) => (segment.endsLocal > last ? segment.endsLocal : last),
    '00:00',
  );

/** Greedy by earliest start (a tie goes to the template that ends later, so a full-day template wins over its morning half); adjacent hours and gaps between segments can be shared. */
export function selectAllDayTemplateIds(templates: readonly TemplateChoice[]): string[] {
  const selected: TemplateChoice[] = [];
  const active = templates
    .filter((template) => template.status === 'active')
    .toSorted(
      (a, b) => firstStart(a).localeCompare(firstStart(b)) || lastEnd(b).localeCompare(lastEnd(a)),
    );
  for (const template of active) {
    if (selected.length === SHIFT_DAY_TEMPLATES_MAX) break;
    if (!selected.some((other) => templatesOverlap(template, other))) selected.push(template);
  }
  return selected.map((template) => template.id);
}
