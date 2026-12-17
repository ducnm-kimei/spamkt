'use client';
// S3-18k; US-CUS-09/10; brainstorm §3.13; invariants 2, 7, 8: before/after photos. The list is
// metadata only (no thumbnail). A signed URL is asked for only when "Xem ảnh" is pressed (one
// audited view each) and lives only in this component's state, gone when the viewer closes.
// Upload and delete need customer.clinical.note (the server checks again). No message names the
// file or repeats a URL.
import {
  CLINICAL_PHOTO_KINDS,
  CLINICAL_PHOTO_MAX,
  CLINICAL_PHOTO_MAX_BYTES,
  CLINICAL_SESSION_STATUSES,
  DISPLAY_TIME_ZONE,
  type ClinicalPhotoMeta,
} from '@spamkt/shared';
import { Plus } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ClinicalVisibilityToggle } from '@/components/customers/clinical-visibility-toggle';
import { SELECT_CLASS } from '@/components/customers/custom-field-input';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { useCustomerSessions } from '@/lib/appointments/customer';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import { clinicalDay, useOnConsentGone } from '@/lib/customers/clinical';
import {
  checkPhotoFile,
  CLINICAL_PHOTO_TYPES,
  photoProblem,
  requestPhotoUrl,
  useDeleteClinicalPhoto,
  useUploadClinicalPhoto,
  type PhotoProblem,
} from '@/lib/customers/clinical-photos';

const LIMITS = { max: CLINICAL_PHOTO_MAX, mb: CLINICAL_PHOTO_MAX_BYTES / 1_048_576 };
type Kind = ClinicalPhotoMeta['kind'];
type Viewing = { photo: ClinicalPhotoMeta; url: string | null; failed: boolean; broken: boolean };
const today = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: DISPLAY_TIME_ZONE }).format(new Date());

function UploadForm({
  customerId,
  onClose,
}: Readonly<{ customerId: string; onClose: () => void }>) {
  const t = useTranslations('customers.clinical.photos');
  const { toast } = useToast();
  const ids = useId();
  const upload = useUploadClinicalPhoto(customerId);
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<Kind>('before');
  const [takenOn, setTakenOn] = useState('');
  const [appointmentId, setAppointmentId] = useState('');
  // The session list only helps; when it cannot be read the select stays empty and the upload works.
  const me = useMe();
  const appointments = useCustomerSessions(
    customerId,
    me.data !== undefined && can(me.data, 'appointment.view'),
  );
  const sessions = (appointments.data ?? []).filter((a) =>
    (CLINICAL_SESSION_STATUSES as readonly string[]).includes(a.status),
  );
  const [problem, setProblem] = useState<PhotoProblem | 'type' | 'size' | 'noFile' | null>(null);

  const choose = (picked: File | undefined) => {
    const verdict = picked ? checkPhotoFile(picked) : 'ok';
    setFile(verdict === 'ok' ? (picked ?? null) : null);
    setProblem(verdict === 'ok' ? null : verdict);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (upload.isPending) return;
    if (!file) return setProblem('noFile');
    setProblem(null);
    upload.mutate(
      {
        file,
        kind,
        takenOn: takenOn === '' ? null : takenOn,
        appointmentId: appointmentId === '' ? null : appointmentId,
      },
      {
        onSuccess: () => {
          upload.reset();
          toast({ title: t('uploaded') });
          onClose();
        },
        onError: (error) => setProblem(photoProblem(error)),
      },
    );
  };
  return (
    <form
      noValidate
      aria-label={t('upload')}
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-control border border-line p-3"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-file`} className="text-sm font-medium">
          {t('file')}
        </label>
        <Input
          id={`${ids}-file`}
          type="file"
          accept={CLINICAL_PHOTO_TYPES.join(',')}
          onChange={(event) => choose(event.target.files?.[0])}
        />
        <p className="text-xs text-ink-muted">{t('fileHint', { max: LIMITS.mb })}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${ids}-kind`} className="text-sm font-medium">
            {t('kindLabel')}
          </label>
          <select
            id={`${ids}-kind`}
            value={kind}
            className={SELECT_CLASS}
            onChange={(event) => setKind(event.target.value as Kind)}
          >
            {CLINICAL_PHOTO_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`kind.${k}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${ids}-date`} className="text-sm font-medium">
            {t('takenOn')}
          </label>
          <Input
            id={`${ids}-date`}
            type="date"
            max={today()}
            value={takenOn}
            onChange={(event) => setTakenOn(event.target.value)}
          />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-appointment`} className="text-sm font-medium">
          {t('appointment')}
        </label>
        <select
          id={`${ids}-appointment`}
          value={appointmentId}
          className={SELECT_CLASS}
          onChange={(event) => setAppointmentId(event.target.value)}
        >
          <option value="">{t('appointmentNone')}</option>
          {sessions.map((a) => (
            <option key={a.id} value={a.id}>
              {clinicalDay(a.startsAt)} · {a.serviceName}
            </option>
          ))}
        </select>
      </div>
      {problem !== null ? (
        <Notice tone="danger" live>
          {t(`error.${problem}`, { max: problem === 'limit' ? LIMITS.max : LIMITS.mb })}
        </Notice>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" aria-disabled={upload.isPending} onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button type="submit" aria-disabled={upload.isPending}>
          {t('submit')}
        </Button>
      </div>
    </form>
  );
}

export function ClinicalPhotos({
  customerId,
  photos,
}: Readonly<{ customerId: string; photos: ClinicalPhotoMeta[] }>) {
  const t = useTranslations('customers.clinical.photos');
  const session = useAuthSession();
  const me = useMe();
  const canNote = me.data !== undefined && can(me.data, 'customer.clinical.note');
  const remove = useDeleteClinicalPhoto(customerId);
  const onConsentGone = useOnConsentGone(customerId);
  const [viewing, setViewing] = useState<Viewing | null>(null);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<ClinicalPhotoMeta | null>(null);
  const latest = useRef(0);

  const label = (p: ClinicalPhotoMeta) =>
    t('label', {
      kind: t(`kind.${p.kind}`),
      date: p.takenOn ? clinicalDay(p.takenOn) : t('unknownDate'),
    });
  // Each press asks for one URL; an answer that arrives after the viewer closed is dropped.
  const view = (photo: ClinicalPhotoMeta) => {
    const turn = ++latest.current;
    setViewing({ photo, url: null, failed: false, broken: false });
    const settle = (next: Partial<Viewing>) =>
      setViewing((v) => (latest.current === turn && v ? { ...v, ...next } : v));
    requestPhotoUrl(session.api(), customerId, photo.id).then(
      (url) => settle({ url }),
      (error: unknown) => {
        void onConsentGone(error);
        settle({ failed: true });
      },
    );
  };
  const close = () => {
    latest.current += 1;
    setViewing(null);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-ink-muted">{t('count', { count: photos.length })}</p>
        {canNote && !adding ? (
          <Button variant="outline" onClick={() => setAdding(true)}>
            <Plus aria-hidden="true" />
            {t('upload')}
          </Button>
        ) : null}
      </div>
      {canNote && adding ? (
        <UploadForm customerId={customerId} onClose={() => setAdding(false)} />
      ) : null}
      {photos.length === 0 ? null : (
        <ul className="flex flex-col gap-2">
          {photos.map((p) => (
            <li
              key={p.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line p-2"
            >
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge tone={p.kind === 'before' ? 'neutral' : 'brand'}>
                  {t(`kind.${p.kind}`)}
                </Badge>
                <span>
                  {t('meta', {
                    date: p.takenOn ? clinicalDay(p.takenOn) : t('unknownDate'),
                    by: p.uploadedBy.name ?? t('unknownUser'),
                  })}
                </span>
                {p.appointmentId ? <Badge tone="neutral">{t('appointmentBadge')}</Badge> : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <ClinicalVisibilityToggle
                  customerId={customerId}
                  itemKind="photo"
                  itemId={p.id}
                  visibility={p.visibility}
                  label={label(p)}
                />
                <Button
                  variant="outline"
                  aria-label={t('viewLabel', { photo: label(p) })}
                  onClick={() => view(p)}
                >
                  {t('view')}
                </Button>
                {canNote ? (
                  <Button
                    variant="outline"
                    aria-label={t('deleteLabel', { photo: label(p) })}
                    onClick={() => setDeleting(p)}
                  >
                    {t('delete')}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Dialog
        open={viewing !== null}
        onOpenChange={(open) => !open && close()}
        title={viewing ? label(viewing.photo) : ''}
        className="max-w-2xl"
      >
        {viewing === null ? null : viewing.url !== null && !viewing.broken ? (
          // A plain <img>: a signed URL of at most 5 minutes, nothing to optimise or cache.
          <img
            src={viewing.url}
            alt={label(viewing.photo)}
            referrerPolicy="no-referrer"
            className="max-h-[70dvh] w-full rounded-control object-contain"
            onError={() => setViewing((v) => (v ? { ...v, broken: true } : v))}
          />
        ) : viewing.failed || viewing.broken ? (
          <div className="flex flex-col items-start gap-3">
            <Notice tone="danger" live>
              {viewing.failed ? t('urlError') : t('broken')}
            </Notice>
            <Button variant="outline" onClick={() => view(viewing.photo)}>
              {t('retry')}
            </Button>
          </div>
        ) : (
          <p className="text-sm text-ink-muted">{t('loading')}</p>
        )}
      </Dialog>
      {canNote && photos.length > 0 ? (
        <ConfirmDialog
          open={deleting !== null}
          title={t('deleteTitle')}
          body={t('deleteBody')}
          confirmLabel={t('deleteConfirm')}
          pending={remove.isPending}
          error={remove.isError ? t('deleteError') : null}
          onClose={() => {
            setDeleting(null);
            remove.reset();
          }}
          onConfirm={() => {
            if (!deleting || remove.isPending) return;
            remove.mutate(deleting.id, { onSuccess: () => setDeleting(null) });
          }}
        />
      ) : null}
    </div>
  );
}
