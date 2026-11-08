'use client';

import { Flower2 } from 'lucide-react';
import type { ReactNode, Ref } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { ThemeToggle } from '@/components/ui/theme-switch';

export function AuthFrame({
  title,
  children,
  titleRef,
  welcome = false,
  copy: given,
}: Readonly<{
  title: string;
  children: ReactNode;
  titleRef?: Ref<HTMLHeadingElement>;
  welcome?: boolean;
  /** The hero copy of another area (Super Admin); the tenant copy when left out. */
  copy?: { tagline: string; eyebrow: string; heroTitle: string; heroLead: string };
}>) {
  const t = useTranslations('authFrame');
  const copy = given ?? {
    tagline: t('logoTagline'),
    eyebrow: t('eyebrow'),
    heroTitle: t('heroTitle'),
    heroLead: t('heroLead'),
  };
  return (
    <div className="relative grid min-h-dvh grid-cols-[1.1fr_1fr] bg-surface-raised phone:grid-cols-1 phone:content-start">
      <div className="relative flex min-w-0 flex-col justify-between overflow-hidden bg-hero px-15 py-11 phone:px-6 phone:py-6">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-brand">
          <Flower2 aria-hidden="true" className="size-8" />
          <span className="text-3xl font-bold tracking-tighter">{t('logo')}</span>
          <span className="self-end pb-1 text-xs tracking-widest">{copy.tagline}</span>
        </div>
        <div className="relative my-auto py-16 phone:hidden">
          <p className="relative z-1 mb-5 text-xs font-bold tracking-[0.15em] text-brand uppercase">
            {copy.eyebrow}
          </p>
          <p className="relative z-1 max-w-110 font-display text-[64px] leading-[1.15] tracking-[-2px] text-brand-deep">
            {copy.heroTitle}
          </p>
          <p className="relative z-1 mt-6 max-w-100 text-sm leading-[1.8] text-ink-muted">
            {copy.heroLead}
          </p>
        </div>
        <Flower2
          aria-hidden="true"
          strokeWidth={0.5}
          className="pointer-events-none absolute right-[-150px] bottom-15 size-[390px] -rotate-20 text-brand opacity-16 phone:hidden"
        />
      </div>
      <div className="absolute top-[calc(16px+env(safe-area-inset-top,0px))] right-[calc(16px+env(safe-area-inset-right,0px))] rounded-control border border-line bg-surface-raised">
        <ThemeToggle />
      </div>
      <main className="relative m-auto w-full min-w-0 max-w-107.5 px-8.75 py-16 phone:px-[25px] phone:pt-20 phone:pb-11">
        <div
          aria-hidden="true"
          className="mb-6 flex size-17 items-center justify-center rounded-full border border-line bg-brand-soft text-brand phone:hidden"
        >
          <Flower2 className="size-8" />
        </div>
        {welcome ? (
          <div className="mb-4 flex flex-col items-start gap-3">
            <Badge tone="brand">{t('welcome')}</Badge>
            <p className="text-sm text-ink-muted">{t('lead')}</p>
          </div>
        ) : null}
        <h1
          ref={titleRef}
          tabIndex={-1}
          className="mb-4 text-[32px] leading-tight font-semibold text-balance outline-none phone:text-[34px]"
        >
          {title}
        </h1>
        <div className="flex flex-col gap-4">{children}</div>
      </main>
    </div>
  );
}
