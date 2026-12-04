import type { AuthSession } from '../auth/session';

export const INVENTORY_QUERY_KEY = ['inventory'] as const;
export const INVENTORY_AVAILABILITY_QUERY_KEY = [...INVENTORY_QUERY_KEY, 'availability'] as const;

export async function runInventoryRequest<T>(
  session: Pick<AuthSession, 'identityGeneration'>,
  request: () => Promise<T>,
): Promise<T> {
  const generation = session.identityGeneration();
  const check = () => {
    if (generation !== session.identityGeneration())
      throw new DOMException('Identity changed', 'AbortError');
  };
  try {
    const result = await request();
    check();
    return result;
  } catch (error) {
    check();
    throw error;
  }
}
