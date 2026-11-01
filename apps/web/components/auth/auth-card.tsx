// The centred card shared by the login, activation and reset pages. Mobile first; from sm up it is a
// 400 px card in the middle of the screen (wireframes/login.md).
import type { ReactNode, Ref } from 'react';

export function AuthCard({
  title,
  brand,
  children,
  titleRef,
}: Readonly<{
  title: string;
  brand: string;
  children: ReactNode;
  titleRef?: Ref<HTMLHeadingElement>;
}>) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-100 flex-col justify-center gap-4 px-4 py-8">
      <p className="text-sm font-semibold tracking-wide text-brand">{brand}</p>
      <div className="flex flex-col gap-4 rounded-lg border border-line bg-surface-raised p-5">
        <h1
          ref={titleRef}
          tabIndex={-1}
          className="text-lg leading-tight font-semibold text-balance outline-none"
        >
          {title}
        </h1>
        {children}
      </div>
    </main>
  );
}

/** An error line: announced when it appears, linked to its field by id. */
export function FormError({ id, children }: Readonly<{ id: string; children: ReactNode }>) {
  return (
    <p id={id} role="alert" className="text-sm font-medium text-ink">
      <span aria-hidden="true">! </span>
      {children}
    </p>
  );
}
