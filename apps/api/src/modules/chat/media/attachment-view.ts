import type { MediaStorage } from '../../../platform/storage/media-storage.js';

export interface StoredAttachmentRow {
  id: string;
  kind: string;
  status: string;
  errorCode: string | null;
  storageKey: string | null;
  thumbnailKey: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
}

export interface AttachmentView {
  id: string;
  kind: string;
  status: string;
  mimeType: string | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  url: string | null;
  thumbnailUrl: string | null;
  errorCode: string | null;
}

export async function attachmentView(
  storage: Pick<MediaStorage, 'createReadUrl'>,
  tenantId: string,
  row: StoredAttachmentRow,
): Promise<AttachmentView> {
  const stored = row.status === 'stored';
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    width: row.width,
    height: row.height,
    url:
      stored && row.storageKey !== null
        ? await storage.createReadUrl(
            tenantId,
            row.storageKey,
            row.mimeType ?? 'application/octet-stream',
          )
        : null,
    thumbnailUrl:
      stored && row.thumbnailKey !== null
        ? await storage.createReadUrl(tenantId, row.thumbnailKey, 'image/webp')
        : null,
    errorCode: row.errorCode,
  };
}
