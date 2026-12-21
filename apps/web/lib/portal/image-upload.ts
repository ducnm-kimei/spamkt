import { AssetStorageError } from '@/lib/portal/settings';

export async function putToSlot(
  slot: { url: string; fields: Record<string, string> },
  file: File,
): Promise<void> {
  const form = new FormData();
  for (const [key, value] of Object.entries(slot.fields)) form.append(key, value);
  form.append('file', file);
  const stored = await fetch(slot.url, { method: 'POST', body: form }).catch(() => null);
  if (!stored?.ok) throw new AssetStorageError();
}
