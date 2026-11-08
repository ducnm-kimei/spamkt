// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeSwitch, ThemeToggle } from '@/components/ui/theme-switch';
import { I18nProvider } from '@/lib/i18n-provider';
import { brandColors } from '@/lib/generated/brand-colors';
import { THEME_STORAGE_KEY, themeInitScript } from '@/lib/theme/theme';

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.getElementById('theme-color-manual')?.remove();
});

it('changes the document theme and radio state on click, with 44px targets', async () => {
  render(
    <I18nProvider now={new Date(0)}>
      <ThemeSwitch />
    </I18nProvider>,
  );
  expect(screen.getByRole('radiogroup', { name: 'Giao diện' })).toBeTruthy();
  const user = userEvent.setup();
  for (const [label, mode] of [
    ['Sáng', 'light'],
    ['Tối', 'dark'],
    ['Theo hệ thống', null],
  ] as const) {
    const radio = screen.getByRole('radio', { name: label });
    await user.click(radio);
    expect(document.documentElement.getAttribute('data-theme')).toBe(mode);
    expect(radio.getAttribute('aria-checked')).toBe('true');
    expect(radio.className.split(' ')).toContain('h-11');
    expect(
      screen.getAllByRole('radio').filter((item) => item.getAttribute('aria-checked') === 'true'),
    ).toHaveLength(1);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe(mode ?? 'system');
  }
});

it('still changes theme when storage writes throw', async () => {
  render(
    <I18nProvider now={new Date(0)}>
      <ThemeSwitch />
    </I18nProvider>,
  );
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Storage denied');
  });
  await userEvent.click(screen.getByRole('radio', { name: 'Tối' }));
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(screen.getByRole('radio', { name: 'Tối' }).getAttribute('aria-checked')).toBe('true');
});

it('moves radio selection and focus with arrow keys and maintains one tab stop', async () => {
  render(
    <I18nProvider now={new Date(0)}>
      <ThemeSwitch />
    </I18nProvider>,
  );
  const user = userEvent.setup();
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Theo hệ thống' }));
  for (const [key, label] of [
    ['{ArrowRight}', 'Sáng'],
    ['{ArrowDown}', 'Tối'],
    ['{ArrowLeft}', 'Sáng'],
    ['{ArrowUp}', 'Theo hệ thống'],
  ] as const) {
    await user.keyboard(key);
    const radio = screen.getByRole('radio', { name: label });
    expect(document.activeElement).toBe(radio);
    expect(radio.getAttribute('aria-checked')).toBe('true');
    expect(screen.getAllByRole('radio').filter((item) => item.tabIndex === 0)).toEqual([radio]);
  }
});

it('reflects the saved preference applied by the existing pre-paint script on mount', () => {
  localStorage.setItem(THEME_STORAGE_KEY, 'dark');
  // The root layout runs this before mounting any theme control.
  Function(themeInitScript({ light: brandColors.light.brand, dark: brandColors.dark.brand }))();
  render(
    <I18nProvider now={new Date(0)}>
      <ThemeSwitch />
    </I18nProvider>,
  );
  expect(screen.getByRole('radio', { name: 'Tối' }).getAttribute('aria-checked')).toBe('true');
});

it('cycles light, dark and system and names the current and next modes', async () => {
  render(
    <I18nProvider now={new Date(0)}>
      <ThemeToggle />
    </I18nProvider>,
  );
  const user = userEvent.setup();
  for (const [current, next, mode] of [
    ['Theo hệ thống', 'Sáng', 'light'],
    ['Sáng', 'Tối', 'dark'],
    ['Tối', 'Theo hệ thống', null],
  ] as const) {
    const button = screen.getByRole('button', {
      name: `Giao diện: ${current}. Bấm để chuyển sang ${next}`,
    });
    expect(button.className.split(' ')).toContain('size-11');
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    await user.click(button);
    expect(document.documentElement.getAttribute('data-theme')).toBe(mode);
  }
});
