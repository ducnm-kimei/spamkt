// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import { DayPicker } from '../components/shifts/day-picker';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const DAYS = [
  '2026-11-16',
  '2026-11-17',
  '2026-11-18',
  '2026-11-19',
  '2026-11-20',
  '2026-11-21',
  '2026-11-22',
];

const show = (props: Partial<Parameters<typeof DayPicker>[0]> = {}) => {
  const onChange = vi.fn();
  render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <DayPicker
        days={DAYS}
        counts={new Map()}
        value="2026-11-16"
        today="2026-11-16"
        onChange={onChange}
        {...props}
      />
    </IntlProvider>,
  );
  return onChange;
};

afterEach(cleanup);

describe('DayPicker', () => {
  it('renders a named group of seven day buttons with the selected day pressed', () => {
    show();
    const group = screen.getByRole('group', { name: 'Chọn ngày trong tuần' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons).toHaveLength(7);
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual([
      'true',
      'false',
      'false',
      'false',
      'false',
      'false',
      'false',
    ]);
  });

  it('marks only today with aria-current="date"', () => {
    show({ today: '2026-11-17' });
    const chips = screen.getAllByRole('button');
    expect(chips.filter((b) => b.getAttribute('aria-current') === 'date')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /17\/11/ }).getAttribute('aria-current')).toBe(
      'date',
    );
  });

  it('names each chip with the appointment count and shows the count only when positive', () => {
    show({ counts: new Map<string, number>([['2026-11-18', 2]]) });
    const wed = screen.getByRole('button', { name: /^T4 .*18\/11: 2 lịch/ });
    expect(wed.textContent).toContain('2');
    const mon = screen.getByRole('button', { name: /^T2 .*16\/11: 0 lịch/ });
    expect(mon.textContent).not.toContain('0');
  });

  it('calls onChange once with the clicked date', async () => {
    const user = userEvent.setup();
    const onChange = show();
    await user.click(screen.getByRole('button', { name: /18\/11/ }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('2026-11-18');
  });

  it('activates chips with Enter and Space as native buttons', async () => {
    const user = userEvent.setup();
    const onChange = show();
    const chips = screen.getAllByRole('button');
    expect(chips.every((b) => b.tagName === 'BUTTON' && !(b as HTMLButtonElement).disabled)).toBe(
      true,
    );
    await user.tab();
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('2026-11-16');
    await user.tab();
    await user.keyboard(' ');
    expect(onChange).toHaveBeenLastCalledWith('2026-11-17');
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
