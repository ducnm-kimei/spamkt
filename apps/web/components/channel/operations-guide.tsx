'use client';
// Cài đặt → Kênh Zalo → Chi tiết (S2-20a; wireframe channel-accounts.md note 1): a short operations
// guide for the spa, gated by channel.view like ChannelPage. Q-08: Zalo PC alongside is allowed,
// only Zalo Web kicks the session. Button and state names are filled from their own keys, so the guide
// follows any rename. Static: no request beyond /me, no realtime.
import type { SessionState } from '@spamkt/shared';
import Link from 'next/link';
import { useId, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { ForbiddenPage } from '@/components/app/status-page';
import { can, useMe } from '@/lib/auth/use-me';
import { stateGlyph } from '@/lib/channel/labels';

type GuideState = SessionState | 'unconfirmed';
const STATES: readonly GuideState[] = [
  'connected',
  'connecting',
  'unconfirmed',
  'disconnected',
  'qr_required',
  'taken_over',
  'blocked',
];
const BOARD_COLUMNS = ['lastEvent', 'lastProbe', 'drops', 'reason'] as const;
const TROUBLES = ['missing', 'expired', 'declined', 'wrongAccount', 'unknown', 'slow'] as const;

const glyphOf = (state: GuideState) =>
  state === 'unconfirmed' ? stateGlyph('connected', true) : stateGlyph(state);

export function OperationsGuide() {
  const me = useMe();
  if (!me.data) return null;
  if (!can(me.data, 'channel.view')) return <ForbiddenPage />;
  return <Guide />;
}

function Section({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-lg font-semibold text-balance">
        {title}
      </h2>
      {children}
    </section>
  );
}

const LIST = 'flex list-disc flex-col gap-2 pl-5 text-sm';

function Guide() {
  const t = useTranslations('channel');
  const tm = useTranslations('inbox.message');
  const state = (s: GuideState) => t(`state.${s}`);
  const names = {
    connect: t('connect.button'),
    showQr: t('connect.showQr'),
    newCode: t('qr.newCode'),
    rescan: t('rescan.button'),
    remove: t('remove.button'),
    connecting: state('connecting'),
    connected: state('connected'),
    disconnected: state('disconnected'),
    qrRequired: state('qr_required'),
    takenOver: state('taken_over'),
    otherDevice: tm('otherDevice'),
    unknown: tm('state.unknown'),
    board: t('board.title'),
    statesTitle: t('guide.states.title'),
  };

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-bold text-balance">{t('guide.title')}</h1>
        <p className="text-ink-muted">{t('guide.intro')}</p>
        <Link
          href="/cai-dat/kenh-zalo"
          className="text-sm text-brand underline-offset-4 hover:underline"
        >
          {t('guide.back')}
        </Link>
      </div>

      <Section title={t('guide.before.title')}>
        <ul className={LIST}>
          <li>{t('guide.before.ownAccount')}</li>
          <li>{t('guide.before.ownerOnly')}</li>
          <li>{t('guide.before.oneAccount')}</li>
          <li>{t('guide.before.history')}</li>
        </ul>
      </Section>

      <Section title={t('guide.connect.title')}>
        <ol className="flex list-decimal flex-col gap-2 pl-5 text-sm">
          <li>{t('guide.connect.open', names)}</li>
          <li>{t('guide.connect.scan')}</li>
          <li>{t('guide.connect.wait', names)}</li>
          <li>{t('guide.connect.expiry', names)}</li>
        </ol>
        <p className="rounded-lg border border-line bg-surface-raised p-4 text-sm">
          {t('guide.connect.note')}
        </p>
      </Section>

      <Section title={t('guide.devices.title')}>
        <ul className={LIST}>
          <li>{t('guide.devices.web', names)}</li>
          <li>{t('guide.devices.pc')}</li>
          <li>{t('guide.devices.phone', names)}</li>
          <li>{t('guide.devices.author')}</li>
        </ul>
      </Section>

      <Section title={t('guide.states.title')}>
        <p className="text-sm">{t('guide.states.intro', names)}</p>
        <dl className="flex flex-col gap-3 text-sm">
          {STATES.map((s) => (
            <div key={s} className="rounded-lg border border-line p-3">
              <dt className="font-medium text-ink">
                <span aria-hidden="true">{glyphOf(s)}</span> <span>{state(s)}</span>
              </dt>
              <dd className="mt-1">{t(`guide.states.${s}.meaning`)}</dd>
              <dd className="mt-1 text-ink-muted">{t(`guide.states.${s}.action`, names)}</dd>
            </div>
          ))}
        </dl>
        <ul className={LIST}>
          {BOARD_COLUMNS.map((c) => (
            <li key={c}>{t(`guide.states.board.${c}`, { ...names, column: t(`board.${c}`) })}</li>
          ))}
        </ul>
        <p className="text-sm">{t('guide.states.alert')}</p>
      </Section>

      <Section title={t('guide.rescan.title')}>
        <ul className={LIST}>
          <li>{t('guide.rescan.when', names)}</li>
          <li>{t('guide.rescan.sameAccount')}</li>
        </ul>
      </Section>

      <Section title={t('guide.remove.title')}>
        <ul className={LIST}>
          <li>{t('guide.remove.how', names)}</li>
          <li>{t('guide.remove.after')}</li>
        </ul>
      </Section>

      <Section title={t('guide.trouble.title')}>
        <dl className="flex flex-col gap-3 text-sm">
          {TROUBLES.map((k) => (
            <div key={k}>
              <dt className="font-semibold text-ink">{t(`guide.trouble.${k}.q`, names)}</dt>
              <dd className="mt-1">{t(`guide.trouble.${k}.a`, names)}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </main>
  );
}
