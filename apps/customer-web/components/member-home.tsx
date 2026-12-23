'use client';
// "/" for a signed-in customer: greeting, shortcuts, the next appointment and active packages.
// Guests (and any failure of "who am I") keep the public home. No phone number and no skin data
// are fetched or shown here; every section loads on its own and fails on its own.
import { useQueryClient } from '@tanstack/react-query';
import { CalendarDays, CalendarPlus, Phone, ShoppingBag, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { appointmentStatusView, whenOf } from '../lib/portal/appointment-view';
import { ME_KEY, isUnauthenticated, useMe } from '../lib/portal/booking';
import { useFeatures } from '../lib/portal/features';
import { packageStatusView } from '../lib/portal/package-view';
import { usePackages } from '../lib/portal/packages';
import { useBranches, usePublicHome } from '../lib/portal/public';
import { useAppointments } from './appointments-tab';
import { ContactSheet } from './contact-sheet';
import { CustomerShell } from './customer-shell';
import { OffersEmpty, Phase2HomeRows } from './orders-tab';
import { PublicHome } from './public-home';

/** The member card shows at most two active packages. */
const PACKAGE_CARDS_MAX = 2;
const UPCOMING_STATUSES = ['pending', 'proposed', 'confirmed'];

export function initialsOf(name: string | null): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return words
    .slice(-2)
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toUpperCase();
}

function Skeleton({ label }: Readonly<{ label: string }>) {
  return (
    <div aria-label={label} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function SectionError({ onRetry }: Readonly<{ onRetry: () => void }>) {
  return (
    <section className="khach-card" role="alert">
      <p>
        <strong>{t('errors.generic')}</strong>
      </p>
      <button className="khach-action" onClick={onRetry} type="button">
        {t('errors.retry')}
      </button>
    </section>
  );
}

/** A 401 in any section means the session ended: ask "who am I" again, the gate shows the guest home. */
function useSignedOutReset(error: unknown) {
  const queryClient = useQueryClient();
  const out = isUnauthenticated(error);
  useEffect(() => {
    if (out) void queryClient.resetQueries({ queryKey: ME_KEY });
  }, [out, queryClient]);
}

function SectionHead({ id, title, href }: Readonly<{ id: string; title: string; href: string }>) {
  return (
    <div className="khach-section-head">
      <h2 className="khach-section-title" id={id}>
        {title}
      </h2>
      <Link aria-describedby={id} href={href}>
        {t('homeMember.seeAll')} <span aria-hidden="true">›</span>
      </Link>
    </div>
  );
}

function UpcomingSection() {
  const query = useAppointments('upcoming');
  useSignedOutReset(query.error);
  // The server list is by status; a visit left unclosed by the spa stays in it after its time.
  const [now] = useState(() => Date.now());
  const item = query.data?.pages
    .flatMap((page) => page.items)
    .find(
      (appointment) =>
        UPCOMING_STATUSES.includes(appointment.status) &&
        // A proposal waits for an answer at its own time, not at the time first asked for.
        Date.parse(appointment.proposal?.endsAt ?? appointment.endsAt) > now,
    );
  // Ascending order: a first page full of ended visits can hide the next one.
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  const searching = item === undefined && hasNextPage && !isError;
  useEffect(() => {
    if (searching && !isFetchingNextPage) void fetchNextPage();
  }, [searching, isFetchingNextPage, fetchNextPage]);
  let body: ReactNode;
  if (query.isPending || searching || isUnauthenticated(query.error)) {
    body = <Skeleton label={t('appointments.loading')} />;
  } else if (query.isError) {
    body = <SectionError onRetry={() => void query.refetch()} />;
  } else if (item === undefined) {
    body = (
      <section className="khach-card">
        <p>{t('appointments.emptyUpcoming')}</p>
        <Link className="khach-action" href="/dat-lich">
          {t('homeMember.book')}
        </Link>
      </section>
    );
  } else {
    const when = whenOf(item.startsAt);
    const view = appointmentStatusView(item.status);
    body = (
      <Link className="khach-card khach-card-link" href="/lich-hen">
        <p>
          <strong>
            {when.date} · {when.time}
          </strong>
        </p>
        <p>{item.serviceName}</p>
        <p>{item.branchName}</p>
        <span className={`khach-badge khach-tone-${view.tone}`}>{t(view.labelKey)}</span>
      </Link>
    );
  }
  return (
    <section aria-labelledby="khach-upcoming">
      <SectionHead href="/lich-hen" id="khach-upcoming" title={t('homeMember.upcoming')} />
      {body}
    </section>
  );
}

function PackagesSection() {
  const query = usePackages();
  useSignedOutReset(query.error);
  const active = (query.data?.pages[0]?.items ?? [])
    .filter((p) => p.displayStatus === 'active' || p.displayStatus === 'near_empty')
    .slice(0, PACKAGE_CARDS_MAX);
  let body: ReactNode;
  if (query.isPending || isUnauthenticated(query.error)) {
    body = <Skeleton label={t('treatments.loading')} />;
  } else if (query.isError) {
    body = <SectionError onRetry={() => void query.refetch()} />;
  } else if (active.length === 0) {
    body = (
      <section className="khach-card">
        <p>{t('treatments.empty')}</p>
      </section>
    );
  } else {
    body = (
      <ul className="khach-list">
        {active.map((p) => {
          const view = packageStatusView(p.displayStatus);
          return (
            <li key={p.id}>
              <Link
                className="khach-card khach-card-link khach-package"
                href={`/lieu-trinh/${p.id}`}
              >
                <div className="khach-package-head">
                  <h3>{p.title}</h3>
                  <span className={`khach-badge khach-tone-${view.tone}`}>{t(view.labelKey)}</span>
                </div>
                {p.totalSessions === null ? (
                  <span>{t('treatments.progressUnlimited', { used: p.usedSessions })}</span>
                ) : (
                  <>
                    <progress
                      aria-label={t('treatments.progressLabel', {
                        title: p.title,
                        used: p.usedSessions,
                        total: p.totalSessions,
                      })}
                      className="khach-progress"
                      max={p.totalSessions}
                      value={p.usedSessions}
                    />
                    <span>
                      {t('treatments.progress', { used: p.usedSessions, total: p.totalSessions })}
                    </span>
                  </>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <section aria-labelledby="khach-packages">
      <SectionHead href="/lieu-trinh" id="khach-packages" title={t('homeMember.packages')} />
      {body}
    </section>
  );
}

function MemberHome({ name }: Readonly<{ name: string | null }>) {
  const home = usePublicHome();
  const features = useFeatures();
  const branches = useBranches().data?.branches ?? [];
  const contactable = branches.some((b) => b.publicPhoneE164 !== null || b.zaloUrl !== null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const spa = home.data?.spa;
  const display = name !== null && name.trim() !== '' ? name.trim() : null;

  return (
    <CustomerShell logoUrl={spa?.logoUrl} title={spa?.displayName ?? t('tabs.home')}>
      <div className="khach-home-top">
        <section className="khach-member-hero">
          <span aria-hidden="true" className="khach-avatar">
            {initialsOf(display)}
          </span>
          <h2>
            {display === null
              ? t('homeMember.greetingAnon')
              : t('homeMember.greeting', { name: display })}
          </h2>
        </section>
        {features.phase2 && <Phase2HomeRows />}
        <nav aria-label={t('homeMember.shortcuts')} className="khach-shortcuts">
          <Link href="/lieu-trinh">
            <Sparkles aria-hidden="true" size={22} />
            {t('tabs.treatments')}
          </Link>
          {features.phase2 ? (
            <Link href="/don-hang">
              <ShoppingBag aria-hidden="true" size={22} />
              {t('tabs.orders')}
            </Link>
          ) : (
            <Link href="/lich-hen">
              <CalendarDays aria-hidden="true" size={22} />
              {t('tabs.appointments')}
            </Link>
          )}
          {contactable && (
            <button onClick={() => setSheetOpen(true)} type="button">
              <Phone aria-hidden="true" size={22} />
              {t('contact.title')}
            </button>
          )}
          <Link href="/dat-lich">
            <CalendarPlus aria-hidden="true" size={22} />
            {t('homeMember.book')}
          </Link>
        </nav>
      </div>
      {contactable && (
        <ContactSheet branches={branches} onClose={() => setSheetOpen(false)} open={sheetOpen} />
      )}
      <Link className="khach-action khach-action-block" href="/gioi-thieu">
        {t('showcase.link')}
      </Link>
      <UpcomingSection />
      <PackagesSection />
      {features.phase2 && <OffersEmpty />}
    </CustomerShell>
  );
}

export function HomeGate() {
  const me = useMe();
  if (me.isPending) {
    return (
      <CustomerShell title={t('tabs.home')}>
        <Skeleton label={t('home.loading')} />
      </CustomerShell>
    );
  }
  if (me.isError) return <PublicHome />;
  return <MemberHome name={me.data.customer.displayName ?? null} />;
}
