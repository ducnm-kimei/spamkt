'use client';
// Grid of signed skin photos and a full-size viewer. Photos load straight from their signed URL:
// no download button, no fetch + blob, no storage, and no URL or label ever reaches a log.
import { useEffect, useRef, useState } from 'react';
import { t } from '../lib/i18n';

export interface ViewerPhoto {
  id: string;
  label: string;
  url: string;
  expiresAt: string;
}

interface GridProps {
  photos: readonly ViewerPhoto[];
  onExpired: () => void;
  onReload: () => void;
}

const isExpired = (photo: ViewerPhoto) => Date.parse(photo.expiresAt) <= Date.now();

function Viewer({
  photo,
  onClose,
  onExpired,
}: Readonly<{ photo: ViewerPhoto; onClose: () => void; onExpired: () => void }>) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const expired = isExpired(photo);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useEffect(() => {
    if (expired) onExpired();
    // Ask for new links once per open of an expired photo.
  }, [expired]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div aria-label={photo.label} aria-modal="true" className="khach-viewer" role="dialog">
      {expired ? (
        <p role="status">{t('clinical.viewerRefreshing')}</p>
      ) : (
        <img
          alt={photo.label}
          draggable={false}
          loading="lazy"
          onError={onExpired}
          referrerPolicy="no-referrer"
          src={photo.url}
        />
      )}
      <button className="khach-action" onClick={onClose} ref={closeRef} type="button">
        {t('clinical.viewerClose')}
      </button>
    </div>
  );
}

function Thumb({
  photo,
  onOpen,
  onExpired,
  onReload,
  buttonRef,
}: Readonly<{
  photo: ViewerPhoto;
  onOpen: () => void;
  onExpired: () => void;
  onReload: () => void;
  buttonRef: (node: HTMLButtonElement | null) => void;
}>) {
  const expired = isExpired(photo);
  useEffect(() => {
    if (expired) onExpired();
  }, [expired]);
  if (expired) {
    return (
      <div className="khach-photo-thumb">
        <p>{t('clinical.photoExpired')}</p>
        <button className="khach-action" onClick={onReload} type="button">
          {t('clinical.photoReload')}
        </button>
      </div>
    );
  }
  return (
    <button className="khach-photo-thumb" onClick={onOpen} ref={buttonRef} type="button">
      <img
        alt={photo.label}
        draggable={false}
        loading="lazy"
        onError={onExpired}
        referrerPolicy="no-referrer"
        src={photo.url}
      />
    </button>
  );
}

export function PhotoGrid({ photos, onExpired, onReload }: Readonly<GridProps>) {
  const [openId, setOpenId] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement | null>());
  const open = openId === null ? undefined : photos.find((p) => p.id === openId);

  const lastOpened = useRef<string | null>(null);
  if (openId !== null) lastOpened.current = openId;
  const close = () => setOpenId(null);

  useEffect(() => {
    if (openId === null && lastOpened.current !== null) {
      buttons.current.get(lastOpened.current)?.focus();
      lastOpened.current = null;
    }
  }, [openId]);

  return (
    <>
      <div className="khach-photo-grid">
        {photos.map((photo) => (
          <Thumb
            buttonRef={(node) => {
              buttons.current.set(photo.id, node);
            }}
            key={photo.id}
            onExpired={onExpired}
            onOpen={() => setOpenId(photo.id)}
            onReload={onReload}
            photo={photo}
          />
        ))}
      </div>
      {open && <Viewer onClose={close} onExpired={onExpired} photo={open} />}
    </>
  );
}
