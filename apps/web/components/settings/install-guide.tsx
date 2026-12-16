'use client';
// Illustrated, step-by-step install guides opened from Settings → Cài ứng dụng. iOS Safari has no
// automatic install prompt and some Android browsers hide it, so every manual step includes an
// inline SVG drawing of the control to tap. The drawings use only theme tokens and synthetic
// labels: no screenshots with real accounts or data.
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';

export type InstallGuideKind = 'ios' | 'android' | 'in-app';

function Art({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <svg
      viewBox="0 0 320 170"
      role="img"
      aria-label={label}
      className="h-auto w-full max-w-[320px] rounded-control border border-line bg-surface-raised"
    >
      {children}
    </svg>
  );
}

function Phone({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <>
      <rect
        x="40"
        y="6"
        width="240"
        height="136"
        rx="22"
        className="fill-surface stroke-line"
        strokeWidth="2"
      />
      {children}
    </>
  );
}

function SafariShareArt({ label, shareLabel }: Readonly<{ label: string; shareLabel: string }>) {
  return (
    <Art label={label}>
      <Phone>
        <rect
          x="52"
          y="20"
          width="216"
          height="86"
          rx="10"
          className="fill-surface-raised stroke-line"
          strokeWidth="1"
        />
        <rect x="64" y="32" width="120" height="8" rx="4" className="fill-line" />
        <rect x="64" y="49" width="185" height="6" rx="3" className="fill-line" />
        <rect x="64" y="63" width="160" height="6" rx="3" className="fill-line" />
        <rect x="64" y="77" width="140" height="6" rx="3" className="fill-line" />
        <line x1="52" y1="114" x2="268" y2="114" className="stroke-line" strokeWidth="1" />
        <circle cx="80" cy="131" r="4" className="fill-line" />
        <circle cx="120" cy="131" r="4" className="fill-line" />
        <circle cx="200" cy="131" r="4" className="fill-line" />
        <circle cx="240" cy="131" r="4" className="fill-line" />
        <circle cx="160" cy="130" r="15" className="fill-brand" />
        <path
          d="M160 123v10M155 128l5-5 5 5M154 132v5h12v-5"
          fill="none"
          className="stroke-brand-ink"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Phone>
      <text
        x="160"
        y="161"
        textAnchor="middle"
        fontSize="11"
        fontWeight="600"
        className="fill-brand"
      >
        {shareLabel}
      </text>
    </Art>
  );
}

function MenuRowArt({ label, itemLabel }: Readonly<{ label: string; itemLabel: string }>) {
  return (
    <Art label={label}>
      <Phone>
        <rect
          x="58"
          y="18"
          width="204"
          height="114"
          rx="16"
          className="fill-surface stroke-line"
          strokeWidth="1.5"
        />
        <circle cx="78" cy="38" r="7" className="fill-line" />
        <rect x="94" y="34" width="96" height="7" rx="3.5" className="fill-line" />
        <line x1="70" y1="56" x2="250" y2="56" className="stroke-line" strokeWidth="1" />
        <rect
          x="66"
          y="64"
          width="188"
          height="28"
          rx="10"
          className="fill-brand-soft stroke-brand"
          strokeWidth="1.5"
        />
        <rect
          x="77"
          y="72"
          width="13"
          height="13"
          rx="3"
          fill="none"
          className="stroke-brand"
          strokeWidth="2"
        />
        <path
          d="M83.5 75v7M80 78.5h7"
          fill="none"
          className="stroke-brand"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <text x="99" y="82" fontSize="10" fontWeight="600" className="fill-ink">
          {itemLabel}
        </text>
        <line x1="70" y1="102" x2="250" y2="102" className="stroke-line" strokeWidth="1" />
        <circle cx="78" cy="118" r="6" className="fill-line" />
        <rect x="94" y="114" width="110" height="7" rx="3.5" className="fill-line" />
      </Phone>
    </Art>
  );
}

function ConfirmAddArt({
  label,
  addLabel,
  appLabel,
}: Readonly<{ label: string; addLabel: string; appLabel: string }>) {
  return (
    <Art label={label}>
      <Phone>
        <rect
          x="52"
          y="16"
          width="216"
          height="28"
          rx="9"
          className="fill-surface-raised stroke-line"
          strokeWidth="1"
        />
        <rect x="64" y="26" width="96" height="8" rx="4" className="fill-line" />
        <rect x="224" y="19" width="44" height="22" rx="11" className="fill-brand" />
        <text
          x="246"
          y="34"
          textAnchor="middle"
          fontSize="11"
          fontWeight="700"
          className="fill-brand-ink"
        >
          {addLabel}
        </text>
        <rect
          x="126"
          y="56"
          width="68"
          height="68"
          rx="18"
          className="fill-brand-soft stroke-brand"
          strokeWidth="2"
        />
        <rect x="148" y="78" width="24" height="24" rx="6" className="fill-brand" />
        <path
          d="M160 84v12M154 90h12"
          fill="none"
          className="stroke-brand-ink"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        <text x="160" y="140" textAnchor="middle" fontSize="10" className="fill-ink-muted">
          {appLabel}
        </text>
      </Phone>
    </Art>
  );
}

function ChromeMenuArt({ label, menuLabel }: Readonly<{ label: string; menuLabel: string }>) {
  return (
    <Art label={label}>
      <Phone>
        <rect
          x="52"
          y="20"
          width="166"
          height="28"
          rx="14"
          className="fill-surface stroke-line"
          strokeWidth="1"
        />
        <rect x="68" y="30" width="104" height="7" rx="3.5" className="fill-line" />
        <circle cx="260" cy="34" r="16" className="fill-brand" />
        <circle cx="254" cy="34" r="2" className="fill-brand-ink" />
        <circle cx="260" cy="34" r="2" className="fill-brand-ink" />
        <circle cx="266" cy="34" r="2" className="fill-brand-ink" />
        <rect x="64" y="70" width="192" height="8" rx="4" className="fill-line" />
        <rect x="64" y="90" width="150" height="8" rx="4" className="fill-line" />
        <rect x="64" y="110" width="172" height="8" rx="4" className="fill-line" />
      </Phone>
      <text
        x="160"
        y="161"
        textAnchor="middle"
        fontSize="11"
        fontWeight="600"
        className="fill-brand"
      >
        {menuLabel}
      </text>
    </Art>
  );
}

function BrowserSwitchArt({ label }: Readonly<{ label: string }>) {
  return (
    <Art label={label}>
      <Phone>
        <rect
          x="66"
          y="32"
          width="84"
          height="84"
          rx="16"
          className="fill-surface-raised stroke-brand"
          strokeWidth="2"
        />
        <circle cx="108" cy="62" r="13" className="fill-brand-soft stroke-brand" strokeWidth="2" />
        <path
          d="M98 62h20M108 52c-5 6-5 14 0 20M108 52c5 6 5 14 0 20"
          fill="none"
          className="stroke-brand"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <rect x="84" y="88" width="48" height="8" rx="4" className="fill-brand" />
        <rect
          x="170"
          y="32"
          width="84"
          height="84"
          rx="16"
          className="fill-surface-raised stroke-line"
          strokeWidth="1.5"
        />
        <circle cx="212" cy="62" r="13" className="fill-brand-soft stroke-brand" strokeWidth="2" />
        <circle cx="212" cy="62" r="5" className="fill-brand" />
        <rect x="188" y="88" width="48" height="8" rx="4" className="fill-line" />
      </Phone>
    </Art>
  );
}

export function InstallGuideDialog({
  kind,
  open,
  onOpenChange,
}: Readonly<{
  kind: InstallGuideKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const t = useTranslations('settings.install.guide');
  const key = kind === 'ios' ? 'ios' : kind === 'android' ? 'android' : 'inApp';

  const steps: readonly { title: string; body: string; art?: ReactNode }[] =
    kind === 'ios'
      ? [
          {
            title: t('ios.step1Title'),
            body: t('ios.step1Body'),
            art: <SafariShareArt label={t('art.share')} shareLabel={t('art.shareLabel')} />,
          },
          {
            title: t('ios.step2Title'),
            body: t('ios.step2Body'),
            art: <MenuRowArt label={t('art.sheet')} itemLabel={t('art.addHomeLabel')} />,
          },
          {
            title: t('ios.step3Title'),
            body: t('ios.step3Body'),
            art: (
              <ConfirmAddArt
                label={t('art.add')}
                addLabel={t('art.addLabel')}
                appLabel={t('art.appLabel')}
              />
            ),
          },
        ]
      : kind === 'android'
        ? [
            {
              title: t('android.step1Title'),
              body: t('android.step1Body'),
              art: <ChromeMenuArt label={t('art.menu')} menuLabel={t('art.menuLabel')} />,
            },
            {
              title: t('android.step2Title'),
              body: t('android.step2Body'),
              art: <MenuRowArt label={t('art.sheet')} itemLabel={t('art.addHomeLabel')} />,
            },
            {
              title: t('android.step3Title'),
              body: t('android.step3Body'),
              art: (
                <ConfirmAddArt
                  label={t('art.add')}
                  addLabel={t('art.addLabel')}
                  appLabel={t('art.appLabel')}
                />
              ),
            },
          ]
        : [
            {
              title: t('inApp.step1Title'),
              body: t('inApp.step1Body'),
              art: <BrowserSwitchArt label={t('art.browser')} />,
            },
            { title: t('inApp.step2Title'), body: t('inApp.step2Body') },
            { title: t('inApp.step3Title'), body: t('inApp.step3Body') },
          ];

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t(`${key}.title`)}
      description={t(`${key}.intro`)}
      className="max-w-xl"
      footer={
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          {t('close')}
        </Button>
      }
    >
      <ol className="flex flex-col gap-4">
        {steps.map((step, index) => (
          <li
            key={step.title}
            className="flex flex-col gap-3 rounded-card border border-line bg-surface p-3"
          >
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="flex size-7 shrink-0 items-center justify-center rounded-full bg-brand text-sm font-semibold text-brand-ink"
              >
                {index + 1}
              </span>
              <h3 className="text-sm font-semibold">{step.title}</h3>
            </div>
            {step.art}
            <p className="text-sm text-ink-muted">{step.body}</p>
          </li>
        ))}
      </ol>
      <Notice tone="info">{t(`${key}.note`)}</Notice>
    </Dialog>
  );
}
