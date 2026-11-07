import { useEffect, useState } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
export type ThemeMode = 'system' | 'light' | 'dark';
const KEY = 'spamkt-demo-theme';
const EVENT = 'spamkt-theme';
export const themeNames: Record<ThemeMode, string> = { system: 'Theo hệ thống', light: 'Sáng', dark: 'Tối' };
const icons = { system: Monitor, light: Sun, dark: Moon };
function read(): ThemeMode { try {
    const v = localStorage.getItem(KEY);
    if (v === 'light' || v === 'dark')
        return v;
}
catch { } return 'system'; }
function apply(mode: ThemeMode) { const root = document.documentElement; if (mode === 'system')
    root.removeAttribute('data-app-theme');
else
    root.setAttribute('data-app-theme', mode); }
apply(read());
export function useTheme(): [ThemeMode, (m: ThemeMode) => void] { const [mode, setMode] = useState<ThemeMode>(read); useEffect(() => { const sync = () => setMode(read()); window.addEventListener(EVENT, sync); return () => window.removeEventListener(EVENT, sync); }, []); const set = (m: ThemeMode) => { try {
    localStorage.setItem(KEY, m);
}
catch { } apply(m); setMode(m); window.dispatchEvent(new Event(EVENT)); }; return [mode, set]; }
export function ThemeSwitch() { const [mode, setMode] = useTheme(); return <div className="theme-switch" role="radiogroup" aria-label="Giao diện">{(['light', 'dark', 'system'] as ThemeMode[]).map(m => { const Icon = icons[m]; return <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? 'active' : ''} onClick={() => setMode(m)}><Icon size={17}/><span>{themeNames[m]}</span></button>; })}</div>; }
export function ThemeToggle({ className = '' }: {
    className?: string;
}) { const [mode, setMode] = useTheme(); const next: ThemeMode = mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light'; const Icon = icons[mode]; return <button type="button" className={'theme-toggle ' + className} aria-label={`Giao diện: ${themeNames[mode]}. Bấm để chuyển sang ${themeNames[next]}`} title={`Giao diện: ${themeNames[mode]}`} onClick={() => setMode(next)}><Icon size={20}/></button>; }
