'use client';
// One staff member (US-TEN-07, 11-13): info, lock / unlock, one-time credential links, role per
// branch and signed-in devices. The server decides who may do what (403/404, ROLE_ESCALATION);
// buttons are hidden here only when the answer is already known: no lock for yourself, for a member
// whose roles reach branches outside your scope, or for the invited (nothing to lock yet).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { ForbiddenPage, NotFoundPage } from '@/components/app/status-page';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, unwrap } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import { staffErrorKey } from '@/lib/staff/errors';
import { useAssignableRoles } from '@/lib/staff/use-roles';
import { BranchRoles } from './branch-roles';
import { LinkReveal } from './link-reveal';
import { StaffSessions } from './staff-sessions';

type Staff = components['schemas']['StaffDto'];

export const staffKey = (id: string) => ['staff', 'detail', id] as const;

function Section({
  title,
  action,
  children,
}: Readonly<{ title: string; action?: ReactNode; children: ReactNode }>) {
  return (
    <section
      aria-label={title}
      className="flex flex-col gap-3 rounded-lg border border-line bg-surface-raised p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function StaffDetail({ id }: Readonly<{ id: string }>) {
  const t = useTranslations('staff.detail');
  const session = useAuthSession();
  const me = useMe();
  const roles = useAssignableRoles(me.data ?? EMPTY_ME);
  const staff = useQuery({
    queryKey: staffKey(id),
    queryFn: () => unwrap(session.api().GET('/users/{id}', { params: { path: { id } } })),
    enabled: !!me.data && can(me.data, 'user.manage'),
  });
  if (me.isPending) return null;
  // Forbidden only when /me answered and the permission is missing; a failed /me is a load error
  // with a way out, not "no permission".
  if (!me.data) return <MeError onRetry={() => void me.refetch()} />;
  if (!can(me.data, 'user.manage')) return <ForbiddenPage />;
  if (staff.error instanceof ApiError && staff.error.status === 404) return <NotFoundPage />;
  if (staff.isError) {
    return (
      <main className="mx-auto flex max-w-3xl flex-col items-start gap-2 px-4 py-6">
        <p role="alert" className="font-medium">
          {t('loadError')}
        </p>
        <Button variant="outline" onClick={() => void staff.refetch()}>
          {t('retry')}
        </Button>
      </main>
    );
  }
  if (!staff.data) return null;
  return <Loaded staff={staff.data} meId={me.data.user.id} me={me.data} roles={roles} />;
}

function MeError({ onRetry }: Readonly<{ onRetry: () => void }>) {
  const t = useTranslations('shell');
  const session = useAuthSession();
  return (
    <main className="mx-auto flex max-w-md flex-col gap-4 px-4 py-12">
      <h1 className="text-xl font-bold text-balance">{t('meError.title')}</h1>
      <p className="text-ink-muted">{t('meError.body')}</p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onRetry}>{t('meError.retry')}</Button>
        <Button variant="outline" onClick={() => void session.logout()}>
          {t('logout')}
        </Button>
      </div>
    </main>
  );
}

// Placeholder while /me loads: hooks must run unconditionally.
const EMPTY_ME = {
  user: { id: '', fullName: '', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [],
  permissions: {},
};

function Loaded({
  staff,
  meId,
  me,
  roles,
}: Readonly<{
  staff: Staff;
  meId: string;
  me: NonNullable<ReturnType<typeof useMe>['data']>;
  roles: ReturnType<typeof useAssignableRoles>;
}>) {
  const t = useTranslations('staff');
  const d = useTranslations('staff.detail');
  const format = useFormatter();
  const session = useAuthSession();
  const client = useQueryClient();
  const { toast } = useToast();
  const [link, setLink] = useState<{ link: string; expiresAt: string } | null>(null);
  const [lockOpen, setLockOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [devices, setDevices] = useState(0);

  const own = staff.id === meId;
  const refresh = () => {
    void client.invalidateQueries({ queryKey: staffKey(staff.id) });
    void client.invalidateQueries({ queryKey: ['staff', 'list'] });
  };

  const issue = useMutation({
    mutationFn: async () => {
      const call =
        staff.status === 'invited'
          ? '/users/{id}/activation-link'
          : '/users/{id}/password-reset-link';
      const { data, error, response } = await session.api().POST(call, {
        params: { path: { id: staff.id } },
        body: {},
      });
      if (!response.ok || !data) throw ApiError.fromResponse(response, error);
      return data;
    },
    onSuccess: setLink,
    onError: (e) => toast({ title: t(`errors.${staffErrorKey(e)}`), kind: 'error' }),
  });

  const toggle = useMutation({
    mutationFn: async (action: 'disable' | 'enable') => {
      const call = action === 'disable' ? '/users/{id}/disable' : '/users/{id}/enable';
      const { error, response } = await session
        .api()
        .POST(call, { params: { path: { id: staff.id } } });
      if (!response.ok) throw ApiError.fromResponse(response, error);
      return action;
    },
    onSuccess: (action) => {
      setLockOpen(false);
      toast({ title: action === 'disable' ? d('actions.locked') : d('actions.unlocked') });
      refresh();
    },
    // Unlock has no dialog to show the error in, so it always toasts (even when a refetch already
    // changed the status); a failed lock shows its error inside its confirmation dialog.
    onError: (e, action) => {
      if (action === 'enable') toast({ title: t(`errors.${staffErrorKey(e)}`), kind: 'error' });
    },
  });

  const canLock = !own && !staff.hasHiddenMemberships && staff.status === 'active';
  const canUnlock = !own && staff.status === 'disabled';
  const created = format.dateTime(new Date(staff.createdAt), { dateStyle: 'short' });

  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-6">
      <Link href="/nhan-vien" className="text-sm text-brand underline-offset-4 hover:underline">
        ← {d('back')}
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-balance">
          {staff.fullName}
          <span className="ml-3 text-base font-normal text-ink-muted">
            {t(`status.${staff.status}`)}
          </span>
        </h1>
        <div className="flex flex-wrap gap-2">
          {!own && staff.status !== 'disabled' ? (
            <Button
              variant="outline"
              aria-disabled={issue.isPending}
              onClick={() => issue.mutate()}
            >
              {staff.status === 'invited' ? d('actions.activationLink') : d('actions.resetLink')}
            </Button>
          ) : null}
          {canLock ? (
            <Button variant="outline" onClick={() => setLockOpen(true)}>
              {d('actions.lock')}
            </Button>
          ) : null}
          {canUnlock ? (
            <Button
              variant="outline"
              aria-disabled={toggle.isPending}
              onClick={() => toggle.mutate('enable')}
            >
              {d('actions.unlock')}
            </Button>
          ) : null}
        </div>
      </div>

      <Section
        title={d('info.title')}
        action={
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
            {d('info.edit')}
          </Button>
        }
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-ink-muted">{d('info.phone')}</dt>
          <dd>{staff.phone ?? d('info.none')}</dd>
          <dt className="text-ink-muted">{d('info.email')}</dt>
          <dd>{staff.email ?? d('info.none')}</dd>
        </dl>
        <p className="text-sm text-ink-muted">{d('info.created', { time: created })}</p>
      </Section>

      <Section title={d('roles.title')}>
        <BranchRoles me={me} staff={staff} roles={roles} />
      </Section>

      <Section title={d('sessions.title')}>
        <StaffSessions userId={staff.id} name={staff.fullName} onCount={setDevices} />
      </Section>

      <Dialog
        open={link !== null}
        onOpenChange={(open) => !open && setLink(null)}
        title={d('actions.linkTitle')}
        description={d('actions.linkBody', { name: staff.fullName })}
        dismissOnBackdrop={false}
      >
        {link ? <LinkReveal link={link.link} expiresAt={link.expiresAt} /> : null}
      </Dialog>

      <ConfirmDialog
        open={lockOpen}
        title={d('actions.lockTitle')}
        body={d('actions.lockBody', { name: staff.fullName, count: devices })}
        confirmLabel={d('actions.lockConfirm')}
        pending={toggle.isPending}
        error={toggle.isError ? t(`errors.${staffErrorKey(toggle.error)}`) : null}
        onConfirm={() => toggle.mutate('disable')}
        onClose={() => {
          setLockOpen(false);
          toggle.reset();
        }}
      />

      <EditInfo staff={staff} open={editing} onClose={() => setEditing(false)} onSaved={refresh} />
    </main>
  );
}

function EditInfo({
  staff,
  open,
  onClose,
  onSaved,
}: Readonly<{ staff: Staff; open: boolean; onClose: () => void; onSaved: () => void }>) {
  const d = useTranslations('staff.detail.info');
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={d('editTitle')}
      dismissOnBackdrop={false}
    >
      {/* Mounted only while open: every opening starts from the current stored name, and a
          cancelled draft is gone. */}
      {open ? <EditForm staff={staff} onClose={onClose} onSaved={onSaved} /> : null}
    </Dialog>
  );
}

function EditForm({
  staff,
  onClose,
  onSaved,
}: Readonly<{ staff: Staff; onClose: () => void; onSaved: () => void }>) {
  const t = useTranslations('staff');
  const d = useTranslations('staff.detail.info');
  const session = useAuthSession();
  const { toast } = useToast();
  const ids = { name: useId(), phone: useId(), email: useId() };
  const [name, setName] = useState(staff.fullName);
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');

  const save = useMutation({
    mutationFn: async () => {
      // The phone and email on screen may be masked: never send them back. Blank keeps the stored one.
      const { error, response } = await session.api().PATCH('/users/{id}', {
        params: { path: { id: staff.id } },
        body: {
          // Only what changed: a stale form never overwrites a newer name.
          ...(name.trim() !== staff.fullName ? { fullName: name.trim() } : {}),
          ...(phone.trim() ? { phone: phone.trim() } : {}),
          ...(email.trim() ? { email: email.trim() } : {}),
        },
      });
      if (!response.ok) throw ApiError.fromResponse(response, error);
    },
    onSuccess: () => {
      toast({ title: d('saved') });
      onSaved();
      setPhone('');
      setEmail('');
      onClose();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending || !name.trim()) return;
    if (name.trim() === staff.fullName && !phone.trim() && !email.trim()) return onClose();
    save.mutate();
  };

  return (
    <>
      <form onSubmit={submit} noValidate className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.name} className="text-sm font-medium">
            {t('create.name')}
          </label>
          <Input id={ids.name} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.phone} className="text-sm font-medium">
            {t('create.phone')}
          </label>
          <Input
            id={ids.phone}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            inputMode="tel"
            autoComplete="off"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.email} className="text-sm font-medium">
            {t('create.email')}
          </label>
          <Input
            id={ids.email}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="off"
          />
          <p className="text-sm text-ink-muted">{d('keepHint')}</p>
        </div>
        {save.isError ? (
          <FormError id="edit-error">{t(`errors.${staffErrorKey(save.error)}`)}</FormError>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t('create.cancel')}
          </Button>
          <Button type="submit" aria-disabled={save.isPending}>
            {save.isPending ? d('saving') : d('save')}
          </Button>
        </div>
      </form>
    </>
  );
}
