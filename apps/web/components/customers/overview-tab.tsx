'use client';
// S3-18c; US-CUS-02, US-CUS-03; brainstorm §3.6; invariants 2, 7: the read-only overview. Everything
// shown is what the profile API returned (masked phone, plain-text notes); custom fields follow
// the field definitions, archived ones are skipped. S3-18d: "Chỉnh sửa" (profile.canEdit), tags
// through the shared editor, and a link to the inbox to change the assignee (chat.assign).
// S3-18e: identities (phones editable) and "Có thể trùng" are their own cards.
import type { CustomerFieldDef } from '@spamkt/shared';
import type { components } from '@/lib/api/schema';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  CreateAppointmentButton,
  CustomerAppointmentsCard,
} from '@/components/appointments/customer-appointments-card';
import { WalkInButton } from '@/components/appointments/walk-in-button';
import { CustomerTagsEditor } from '@/components/inbox/customer-tags-editor';
import { DuplicatesCard } from '@/components/customers/duplicates-card';
import { EditProfileDialog } from '@/components/customers/edit-profile-dialog';
import { IdentitiesCard } from '@/components/customers/identities-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { can, useMe } from '@/lib/auth/use-me';
import { useCustomerFieldDefs } from '@/lib/customers/queries';
import { useCustomerNotes } from '@/lib/inbox/customer';

type Profile = components['schemas']['CustomerDetailDto'];

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;
const formatDate = (value: string) => {
  const match = ISO_DATE.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
};

function Row({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="text-sm break-words">{children}</dd>
    </div>
  );
}

export function OverviewTab({ profile }: Readonly<{ profile: Profile }>) {
  const t = useTranslations('customers');
  const defs = useCustomerFieldDefs(true);
  const notes = useCustomerNotes(profile.id, true);
  const me = useMe();
  const [editing, setEditing] = useState(false);
  const newest = [...profile.conversations].sort((a, b) =>
    b.lastMessageAt.localeCompare(a.lastMessageAt),
  )[0];
  const canChangeAssignee = me.data !== undefined && can(me.data, 'chat.assign') && newest;
  const dash = '—';
  const fieldText = (def: CustomerFieldDef) => {
    const value = profile.customFields[def.key];
    if (value === undefined || value === '') return dash;
    if (def.type === 'boolean') return value === true ? t('overview.yes') : t('overview.no');
    if (def.type === 'date' && typeof value === 'string') return formatDate(value);
    return String(value);
  };
  const fields = (defs.data ?? [])
    .filter((def) => !def.archived)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle as="h2">{t('overview.info')}</CardTitle>
          {profile.canEdit ? (
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              {t('overview.edit')}
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <dl className="flex flex-col gap-3">
            <Row label={t('overview.fullName')}>{profile.fullName ?? dash}</Row>
            <Row label={t('overview.nickname')}>{profile.nickname ?? dash}</Row>
            <Row label={t('overview.customerCode')}>{profile.customerCode ?? dash}</Row>
            <Row label={t('overview.birthDate')}>
              {profile.birthDate ? formatDate(profile.birthDate) : dash}
            </Row>
            <Row label={t('overview.gender')}>{t(`gender.${profile.gender}`)}</Row>
            <Row label={t('overview.address')}>{profile.address ?? dash}</Row>
            <Row label={t('overview.tier')}>{t(`tier.${profile.tier}`)}</Row>
            <Row label={t('overview.stage')}>{t(`stage.${profile.stage}`)}</Row>
            <Row label={t('overview.tags')}>
              <CustomerTagsEditor
                customerId={profile.id}
                summaryId={profile.id}
                tags={profile.tags}
                canEdit={profile.canEdit}
              />
            </Row>
          </dl>
          {fields.length > 0 ? (
            <section aria-labelledby="customer-fields-title" className="flex flex-col gap-3">
              <h3 id="customer-fields-title" className="text-sm font-semibold">
                {t('overview.customFields')}
              </h3>
              <dl className="flex flex-col gap-3">
                {fields.map((def) => (
                  <Row key={def.id} label={def.label}>
                    {fieldText(def)}
                  </Row>
                ))}
              </dl>
            </section>
          ) : null}
          <section aria-labelledby="customer-notes-title" className="flex flex-col gap-2">
            <h3 id="customer-notes-title" className="text-sm font-semibold">
              {t('overview.notes')}
            </h3>
            {notes.data && notes.data.length > 0 ? (
              <ul className="flex flex-col gap-2 text-sm">
                {notes.data.map((note) => (
                  <li key={note.id} className="whitespace-pre-wrap break-words">
                    {note.body}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-ink-muted">{t('overview.noNotes')}</p>
            )}
          </section>
        </CardContent>
      </Card>
      <div className="flex flex-col gap-4">
        <IdentitiesCard profile={profile} />
        <Card>
          <CardHeader>
            <CardTitle as="h2">{t('overview.assignees')}</CardTitle>
          </CardHeader>
          <CardContent>
            {profile.assignees.length > 0 ? (
              <dl className="flex flex-col gap-3">
                {profile.assignees.map((assignee) => (
                  <Row
                    key={`${assignee.kind}-${assignee.userId}`}
                    label={t(`assigneeKind.${assignee.kind}`)}
                  >
                    {assignee.name}
                  </Row>
                ))}
              </dl>
            ) : (
              <p className="text-sm text-ink-muted">{t('overview.noAssignee')}</p>
            )}
            {canChangeAssignee ? (
              <Link
                href={`/hop-chat/${newest.id}`}
                className="mt-3 inline-flex min-h-11 items-center text-sm font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
              >
                {t('overview.changeAssignee')}
              </Link>
            ) : null}
          </CardContent>
        </Card>
        <CreateAppointmentButton
          customer={{
            id: profile.id,
            name: profile.nickname ?? profile.fullName ?? profile.displayName,
          }}
        />
        <WalkInButton
          me={me.data}
          customer={{
            id: profile.id,
            name: profile.nickname ?? profile.fullName ?? profile.displayName,
          }}
        />
        <CustomerAppointmentsCard customerId={profile.id} />
        <DuplicatesCard profileId={profile.id} canEdit={profile.canEdit} />
      </div>
      {profile.canEdit ? (
        <EditProfileDialog
          profile={profile}
          fields={fields}
          open={editing}
          onOpenChange={setEditing}
        />
      ) : null}
    </div>
  );
}
