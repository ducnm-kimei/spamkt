/**
 * Name shown for an appointment's customer. The API returns an empty string when the customer has
 * neither a full name nor a Zalo display name (some Zalo contacts never expose one), and 'Khách'
 * when the viewer may not see the customer, so only the empty case needs the fallback.
 */
export const customerLabel = (name: string | null | undefined, fallback: string): string =>
  name?.trim() || fallback;
