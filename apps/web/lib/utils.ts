// cn(): the class-name helper of the shadcn source components (components.json `utils`). clsx
// joins conditional classes; tailwind-merge drops the earlier of two conflicting utilities, so a
// caller's className (`bg-surface`) replaces a component default (`bg-brand`) instead of racing it.
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
