// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brandColors } from '../lib/generated/brand-colors';
import {
  applyTheme,
  parseThemeMode,
  readStoredTheme,
  storeTheme,
  themeInitScript,
  THEME_STORAGE_KEY,
  type ThemeMode,
} from '../lib/theme/theme';
import { useTheme } from '../lib/theme/use-theme';

const hex = { light: brandColors.light.brand, dark: brandColors.dark.brand };
const manualMeta = () => document.getElementById('theme-color-manual');

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  manualMeta()?.remove();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-theme');
  manualMeta()?.remove();
});

function expectMode(mode: ThemeMode) {
  expect(document.documentElement.dataset.theme).toBe(mode === 'system' ? undefined : mode);
  if (mode === 'system') {
    expect(manualMeta()).toBeNull();
  } else {
    expect(manualMeta()?.getAttribute('name')).toBe('theme-color');
    expect(manualMeta()?.getAttribute('content')).toBe(hex[mode]);
    expect(manualMeta()?.hasAttribute('media')).toBe(false);
    expect(document.head.firstElementChild).toBe(manualMeta());
    expect(document.querySelectorAll('#theme-color-manual')).toHaveLength(1);
  }
}

function ThemeReader({ id }: { id: string }) {
  const [mode, setMode] = useTheme();
  return (
    <button data-testid={id} onClick={() => setMode(mode === 'dark' ? 'system' : 'dark')}>
      {mode}
    </button>
  );
}

describe('theme preference', () => {
  it.each([
    ['system', 'system'],
    ['light', 'light'],
    ['dark', 'dark'],
    ['garbage', 'system'],
    ['', 'system'],
    [null, 'system'],
    [undefined, 'system'],
    [1, 'system'],
    [{}, 'system'],
  ])('parses %j as %s', (value, expected) => {
    expect(parseThemeMode(value)).toBe(expected);
  });

  it.each(['dark', 'light', 'system'] as const)(
    'applies %s and updates manual browser chrome',
    (mode) => {
      applyTheme('dark', hex);
      applyTheme(mode, hex);
      expectMode(mode);
    },
  );

  it('round trips each stored preference and ignores invalid values', () => {
    for (const mode of ['system', 'light', 'dark'] as const) {
      storeTheme(mode);
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe(mode);
      expect(readStoredTheme()).toBe(mode);
    }
    localStorage.setItem(THEME_STORAGE_KEY, 'invalid');
    expect(readStoredTheme()).toBe('system');
  });

  it('survives getItem and setItem throwing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readStoredTheme()).toBe('system');
    expect(() => storeTheme('dark')).not.toThrow();
  });

  it('survives access to localStorage itself throwing', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readStoredTheme()).toBe('system');
    expect(() => storeTheme('light')).not.toThrow();
  });

  it.each(['dark', 'light', 'system', 'garbage'])(
    'initialises before hydration from %s',
    (stored) => {
      localStorage.setItem(THEME_STORAGE_KEY, stored);
      window.eval(themeInitScript(hex));
      expectMode(parseThemeMode(stored));
    },
  );

  it.each(['method', 'accessor'])('initialisation tolerates storage failure (%s)', (failure) => {
    const fail = () => {
      throw new Error('blocked');
    };
    if (failure === 'method') vi.spyOn(Storage.prototype, 'getItem').mockImplementation(fail);
    else vi.spyOn(window, 'localStorage', 'get').mockImplementation(fail);
    expect(() => window.eval(themeInitScript(hex))).not.toThrow();
    expectMode('system');
  });

  it('initialisation replaces an existing manual mode and removes it for system', () => {
    applyTheme('light', hex);
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    window.eval(themeInitScript(hex));
    expectMode('dark');
    localStorage.removeItem(THEME_STORAGE_KEY);
    window.eval(themeInitScript(hex));
    expectMode('system');
  });
});

describe('useTheme', () => {
  it('updates the DOM, storage, and both consumers in the same tab', () => {
    render(
      <>
        <ThemeReader id="one" />
        <ThemeReader id="two" />
      </>,
    );
    fireEvent.click(screen.getByTestId('one'));
    expectMode('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(screen.getByTestId('one').textContent).toBe('dark');
    expect(screen.getByTestId('two').textContent).toBe('dark');
    fireEvent.click(screen.getByTestId('two'));
    expectMode('system');
    expect(screen.getByTestId('one').textContent).toBe('system');
  });

  it('uses the pre-hydration root snapshot even when storage differs', () => {
    applyTheme('light', hex);
    render(<ThemeReader id="one" />);
    expect(screen.getByTestId('one').textContent).toBe('light');
  });

  it('still applies manual choices when persisting is blocked', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<ThemeReader id="one" />);
    fireEvent.click(screen.getByTestId('one'));
    expectMode('dark');
    expect(screen.getByTestId('one').textContent).toBe('dark');
  });

  it('synchronises other-tab changes, removal, invalid values and clear events', () => {
    render(
      <>
        <ThemeReader id="one" />
        <ThemeReader id="two" />
      </>,
    );
    for (const value of ['dark', 'light', 'invalid', null]) {
      const event = new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: value });
      act(() => window.dispatchEvent(event));
      expectMode(parseThemeMode(value));
      expect(screen.getByTestId('one').textContent).toBe(parseThemeMode(value));
      expect(screen.getByTestId('two').textContent).toBe(parseThemeMode(value));
    }
    fireEvent.click(screen.getByTestId('one'));
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: null })));
    expectMode('system');
  });

  it('ignores unrelated storage keys and unsubscribes after unmount', () => {
    const { unmount } = render(<ThemeReader id="one" />);
    fireEvent.click(screen.getByTestId('one'));
    act(() =>
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated', newValue: 'light' })),
    );
    expectMode('dark');
    unmount();
    const event = new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'light' });
    window.dispatchEvent(event);
    expectMode('dark');
  });
});
