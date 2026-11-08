'use client';

import { useSyncExternalStore } from 'react';
import { brandColors } from '../generated/brand-colors';
import { applyTheme, parseThemeMode, storeTheme, THEME_STORAGE_KEY, type ThemeMode } from './theme';

const hex = { light: brandColors.light.brand, dark: brandColors.dark.brand };
const listeners = new Set<() => void>();
const getSnapshot = (): ThemeMode => parseThemeMode(document.documentElement.dataset.theme);
const getServerSnapshot = (): ThemeMode => 'system';
const notify = () => listeners.forEach((listener) => listener());

function onStorage(event: StorageEvent): void {
  if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
  applyTheme(parseThemeMode(event.newValue), hex);
  notify();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}

function setTheme(mode: ThemeMode): void {
  storeTheme(mode);
  applyTheme(mode, hex);
  notify();
}

export function useTheme(): [ThemeMode, (mode: ThemeMode) => void] {
  return [useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot), setTheme];
}
