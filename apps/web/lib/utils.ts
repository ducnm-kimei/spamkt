// cn(): the class-name helper of the shadcn source components (components.json `utils`). clsx
// joins conditional classes; tailwind-merge drops the earlier of two conflicting utilities, so a
// caller's className (`bg-surface`) replaces a component default (`bg-brand`) instead of racing it.
//
// shadcn components here are HAND-PORTED, never added with `npx shadcn add` as is. The CLI writes
// its own CSS variables (`--background`, `--ring`, ... with raw values) into app/globals.css,
// which `make web-check` rejects as raw colours, and its components use classes (`bg-background`,
// `ring-ring`, `text-destructive`) that generate nothing here because the theme resets
// `--color-*`. To add one:
// copy the new-york source (or let the CLI write it, then revert app/globals.css), replace every
// colour class with the app tokens (surface, surface-raised, line, ink, ink-muted, brand,
// brand-ink), keep the focus outline `focus-visible:outline-brand`, and take visible text from the
// Vietnamese catalog.
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
