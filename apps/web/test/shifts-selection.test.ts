import { describe, expect, it } from 'vitest';
import { hasTemplateOverlap, selectAllDayTemplateIds } from '../lib/shifts/selection';

const template = (
  id: string,
  segments: [string, string][],
  status: 'active' | 'archived' = 'active',
) => ({
  id,
  status,
  segments: segments.map(([startsLocal, endsLocal]) => ({ startsLocal, endsLocal })),
});

const morning = template('morning', [['08:00', '12:00']]);
const afternoon = template('afternoon', [['13:00', '17:00']]);
const adjacent = template('adjacent', [['12:00', '13:00']]);
const overlapping = template('overlapping', [['10:00', '14:00']]);
const split = template('split', [
  ['14:00', '16:00'],
  ['08:00', '10:00'],
]);
const gap = template('gap', [['10:00', '14:00']]);

describe('selectAllDayTemplateIds', () => {
  it('prefers the template that ends later when two start together', () => {
    const half = template('half', [['08:00', '14:00']]);
    const full = template('full', [['08:00', '20:00']]);
    expect(selectAllDayTemplateIds([half, full])).toEqual(['full']);
  });

  it.each([
    { name: 'returns no ids for no templates', templates: [], expected: [] },
    {
      name: 'sorts active templates by start time',
      templates: [afternoon, morning],
      expected: ['morning', 'afternoon'],
    },
    {
      name: 'accepts touching endpoints',
      templates: [afternoon, adjacent, morning],
      expected: ['morning', 'adjacent', 'afternoon'],
    },
    {
      name: 'greedily skips overlaps while continuing through the day',
      templates: [overlapping, afternoon, morning],
      expected: ['morning', 'afternoon'],
    },
    {
      name: 'uses every segment and allows another template to fill a gap',
      templates: [gap, afternoon, split],
      expected: ['split', 'gap'],
    },
    {
      name: 'ignores archived templates even when they start first',
      templates: [template('archived', [['07:00', '20:00']], 'archived'), afternoon, morning],
      expected: ['morning', 'afternoon'],
    },
    {
      name: 'keeps API order for templates with the same start time',
      templates: [template('all-day', [['08:00', '17:00']]), morning, afternoon],
      expected: ['all-day'],
    },
    {
      name: 'selects at most the six templates accepted by the API',
      templates: Array.from({ length: 7 }, (_, index) =>
        template(`shift-${index}`, [[`0${index}:00`, `0${index + 1}:00`]]),
      ),
      expected: ['shift-0', 'shift-1', 'shift-2', 'shift-3', 'shift-4', 'shift-5'],
    },
  ])('$name', ({ templates, expected }) => {
    expect(selectAllDayTemplateIds(templates)).toEqual(expected);
  });
});

describe('hasTemplateOverlap', () => {
  it.each([
    { name: 'no templates', templates: [], expected: false },
    { name: 'one template', templates: [split], expected: false },
    { name: 'separate shifts', templates: [morning, afternoon], expected: false },
    { name: 'touching endpoints', templates: [morning, adjacent], expected: false },
    { name: 'partial overlap', templates: [morning, overlapping], expected: true },
    {
      name: 'a contained interval',
      templates: [morning, template('inner', [['09:00', '11:00']])],
      expected: true,
    },
    {
      name: 'identical hours on different templates',
      templates: [morning, template('same-hours', [['08:00', '12:00']])],
      expected: true,
    },
    { name: 'overlap in any segment', templates: [split, afternoon], expected: true },
    { name: 'a gap between segments', templates: [split, gap], expected: false },
  ])('$name', ({ templates, expected }) => {
    expect(hasTemplateOverlap(templates)).toBe(expected);
  });
});
