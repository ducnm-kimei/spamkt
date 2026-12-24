'use client';
// The signed-in "Lịch hẹn" tab: upcoming and past appointments of the signed-in customer, the
// spa's proposed time with one accept button, and the branch contact. The server filters by tab
// and owner; this view never shows staff, notes or ids, and offers no cancel or reschedule.
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { bookingErrorKind } from '../lib/booking/errors';
import { t } from '../lib/i18n';
import { appointmentStatusView, whenOf } from '../lib/portal/appointment-view';
import { ME_KEY, isUnauthenticated, useMe } from '../lib/portal/booking';
import { ApiError, call, portalClient, useBranches, type PublicBranch } from '../lib/portal/public';
import { clearDraft } from '../lib/return-flow';
import { ContactSheet } from './contact-sheet';
import { UnavailableNotice } from './customer-shell';
import { GuestTab } from './guest-tab';

type AppointmentTab = 'upcoming' | 'history';

const LIST_KEY = ['portal', 'me', 'appointments'] as const;
const LOGIN_PATH = '/dang-nhap?tiep-tuc=/lich-hen';

export function useAppointments(tab: AppointmentTab) {
  return useInfiniteQuery({
    queryKey: [...LIST_KEY, tab],
    queryFn: ({ pageParam }) =>
      call(() =>
        portalClient().GET('/portal/me/appointments', {
          params: { query: { limit: 20, cursor: pageParam, tab } },
        }),
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
  });
}

type Item = NonNullable<
  ReturnType<typeof useAppointments>['data']
>['pages'][number]['items'][number];

function whenText(iso: string): string {
  const w = whenOf(iso);
  return `${w.weekday} ${w.day}/${w.month} · ${w.time}`;
}

function StatusBadge({ status }: Readonly<{ status: string }>) {
  const view = appointmentStatusView(status);
  return <span className={`khach-badge khach-tone-${view.tone}`}>{t(view.labelKey)}</span>;
}

function Loading() {
  return (
    <div aria-label={t('appointments.loading')} className="khach-skeleton" role="status">
      <div aria-hidden="true" className="khach-skeleton-block" />
    </div>
  );
}

function isExpired(expiresAt: string): boolean {
  const at = Date.parse(expiresAt);
  return !Number.isNaN(at) && at <= Date.now();
}

type ListData = {
  pages: { items: Item[]; nextCursor?: string | null }[];
  pageParams: unknown[];
};

function branchOf(branches: readonly PublicBranch[], item: Item): PublicBranch[] {
  return branches.filter((branch) => branch.name === item.branchName);
}

function AppointmentDialog({
  item,
  branches,
  onClose,
  onContact,
}: Readonly<{
  item: Item | null;
  branches: readonly PublicBranch[];
  onClose: () => void;
  onContact: () => void;
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const titleId = useId();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const open = item !== null;

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      openerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
    if (!open) setNotice(null);
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const handleClose = () => {
      openerRef.current?.focus();
      openerRef.current = null;
      onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);

  const accept = useMutation({
    retry: false,
    mutationFn: (target: Pick<Item, 'id' | 'version'>) =>
      call(() =>
        portalClient().POST('/portal/me/appointments/{id}/accept-proposal', {
          params: { path: { id: target.id } },
          body: { version: target.version },
        }),
      ),
    onSuccess: (data, target) => {
      setNotice(null);
      queryClient.setQueriesData<ListData>({ queryKey: LIST_KEY }, (old) =>
        old === undefined
          ? old
          : {
              ...old,
              pages: old.pages.map((page) => ({
                ...page,
                items: page.items.map((entry) =>
                  entry.id === target.id
                    ? {
                        ...entry,
                        status: data.status,
                        version: data.version,
                        startsAt: data.startsAt,
                        proposal: null,
                      }
                    : entry,
                ),
              })),
            },
      );
      void queryClient.invalidateQueries({ queryKey: LIST_KEY });
      dialogRef.current?.close();
    },
    onError: (error) => {
      const kind = bookingErrorKind(error);
      if (kind === 'needLogin') {
        router.replace(LOGIN_PATH);
        void queryClient.resetQueries({ queryKey: ME_KEY });
        return;
      }
      if (error instanceof ApiError && error.code === 'PROPOSAL_EXPIRED') {
        setNotice(t('appointments.proposalExpired'));
        void queryClient.invalidateQueries({ queryKey: LIST_KEY });
        return;
      }
      if (kind === 'unavailable') {
        void queryClient.invalidateQueries({ queryKey: LIST_KEY });
        dialogRef.current?.close();
        return;
      }
      if (kind === 'conflict' || kind === 'slotTaken') {
        setNotice(t('appointments.proposalChanged'));
        void queryClient.invalidateQueries({ queryKey: LIST_KEY });
        return;
      }
      if (kind === 'notFound') {
        setNotice(t('appointments.notFound'));
        void queryClient.invalidateQueries({ queryKey: LIST_KEY });
        dialogRef.current?.close();
        return;
      }
      setNotice(t('appointments.acceptFailed'));
    },
  });

  const hasContact =
    item !== null &&
    branchOf(branches, item).some((b) => b.publicPhoneE164 !== null || b.zaloUrl !== null);

  return (
    <dialog aria-labelledby={titleId} className="khach-sheet" ref={dialogRef}>
      <div className="khach-sheet-head">
        <h2 id={titleId}>{item?.serviceName ?? ''}</h2>
        <button
          aria-label={t('appointments.close')}
          className="khach-sheet-close"
          onClick={() => dialogRef.current?.close()}
          type="button"
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      {item !== null && (
        <>
          <p>{item.branchName}</p>
          <p>{whenText(item.startsAt)}</p>
          <p>
            <StatusBadge status={item.status} />
          </p>
          {item.closedReason === 'past_due' && <p>{t('appointments.closedPastDue')}</p>}
          {item.status === 'proposed' && item.proposal !== null && (
            <section>
              <p>
                <strong>
                  {t('appointments.proposal', { when: whenText(item.proposal.startsAt) })}
                </strong>
              </p>
              {isExpired(item.proposal.expiresAt) ? (
                <p role="status">{t('appointments.proposalExpired')}</p>
              ) : (
                <button
                  className="khach-action"
                  disabled={accept.isPending}
                  onClick={() => accept.mutate({ id: item.id, version: item.version })}
                  type="button"
                >
                  {accept.isPending ? t('appointments.accepting') : t('appointments.accept')}
                </button>
              )}
            </section>
          )}
          <p aria-live="polite" role="status">
            {notice}
          </p>
          {hasContact ? (
            <div className="khach-actions">
              <button className="khach-action" onClick={onContact} type="button">
                {t('appointments.contact')}
              </button>
            </div>
          ) : (
            <p>{t('appointments.noContact')}</p>
          )}
          <p className="khach-sheet-hint">{t('appointments.hint')}</p>
        </>
      )}
    </dialog>
  );
}

function AppointmentList() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<AppointmentTab>('upcoming');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [contactOpen, setContactOpen] = useState(false);
  const [contactBranches, setContactBranches] = useState<PublicBranch[]>([]);
  const query = useAppointments(tab);
  const branches = useBranches();
  const branchList = useMemo(() => branches.data?.branches ?? [], [branches.data]);

  const items = useMemo(() => {
    const all = (query.data?.pages ?? []).flatMap((page) => page.items);
    const sign = tab === 'upcoming' ? 1 : -1;
    return [...all].sort((a, b) => sign * (Date.parse(a.startsAt) - Date.parse(b.startsAt)));
  }, [query.data, tab]);
  const selected = items.find((item) => item.id === selectedId) ?? null;
  const unauthenticated = query.isError && isUnauthenticated(query.error);

  useEffect(() => {
    if (unauthenticated) void queryClient.resetQueries({ queryKey: ME_KEY });
  }, [unauthenticated, queryClient]);

  const openContact = () => {
    if (selected !== null) setContactBranches(branchOf(branchList, selected));
    setSelectedId(null);
    setContactOpen(true);
  };

  let body;
  if (unauthenticated) {
    body = <Loading />;
  } else if (query.isError && bookingErrorKind(query.error) === 'unavailable') {
    body = <UnavailableNotice />;
  } else if (query.isPending) {
    body = <Loading />;
  } else if (query.isError) {
    body = (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void query.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  } else if (items.length === 0) {
    body = (
      <section className="khach-card">
        <p>{t(tab === 'upcoming' ? 'appointments.emptyUpcoming' : 'appointments.emptyHistory')}</p>
      </section>
    );
  } else {
    body = (
      <ul aria-label={t(`appointments.${tab}`)} className="khach-list">
        {items.map((item) => {
          const when = whenOf(item.startsAt);
          return (
            <li className="khach-card" key={item.id}>
              <div>
                <strong aria-hidden="true">{when.day}</strong>{' '}
                <span aria-hidden="true">T{when.month}</span>
              </div>
              <h3>{item.serviceName}</h3>
              <p>
                <StatusBadge status={item.status} />
              </p>
              <p>{whenText(item.startsAt)}</p>
              <p>{item.branchName}</p>
              {item.closedReason === 'past_due' && <p>{t('appointments.closedPastDue')}</p>}
              {item.status === 'proposed' && item.proposal !== null && (
                <p>{t('appointments.proposal', { when: whenText(item.proposal.startsAt) })}</p>
              )}
              <button
                aria-label={`${t('appointments.view')}: ${item.serviceName}`}
                className="khach-action"
                onClick={() => setSelectedId(item.id)}
                type="button"
              >
                {t('appointments.view')}
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <>
      <div aria-label={t('appointments.tabsLabel')} className="khach-chips" role="group">
        {(['upcoming', 'history'] as const).map((value) => (
          <button
            aria-pressed={tab === value}
            className="khach-chip"
            key={value}
            onClick={() => setTab(value)}
            type="button"
          >
            {t(`appointments.${value}`)}
          </button>
        ))}
      </div>
      {body}
      {query.hasNextPage && (
        <button
          className="khach-action"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
          type="button"
        >
          {t('appointments.more')}
        </button>
      )}
      <Link className="khach-action" href="/dat-lich" onClick={() => clearDraft()}>
        {t('appointments.newBooking')}
      </Link>
      <AppointmentDialog
        branches={branchList}
        item={selected}
        onClose={() => setSelectedId(null)}
        onContact={openContact}
      />
      <ContactSheet
        branches={contactBranches}
        onClose={() => setContactOpen(false)}
        open={contactOpen}
      />
    </>
  );
}

export function AppointmentsTab() {
  const me = useMe();
  if (me.isPending) return <Loading />;
  if (me.isError) {
    const status = (me.error as { status?: number }).status;
    if (isUnauthenticated(me.error) || status === 404) return <GuestTab tab="lich-hen" />;
    return (
      <section className="khach-card" role="alert">
        <p>
          <strong>{t('errors.generic')}</strong>
        </p>
        <button className="khach-action" onClick={() => void me.refetch()} type="button">
          {t('errors.retry')}
        </button>
      </section>
    );
  }
  return <AppointmentList />;
}
