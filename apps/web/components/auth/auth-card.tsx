// Shared by the login, activation and reset pages (and the Super Admin login).
import type { ReactNode } from 'react';

/** An error line: announced when it appears, linked to its field by id. */
export function FormError({ id, children }: Readonly<{ id: string; children: ReactNode }>) {
  return (
    <p id={id} role="alert" className="text-sm font-medium text-ink">
      <span aria-hidden="true">! </span>
      {children}
    </p>
  );
}
