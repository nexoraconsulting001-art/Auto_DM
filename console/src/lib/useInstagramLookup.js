import { useQuery } from '@tanstack/react-query';
import { api } from './api/index.js';
import { postsLookup } from './instagram-lookup.js';

/**
 * 'wait' | 'connect' | 'reconnect' | 'load' for this business (lib/instagram-lookup.js). A screen that lists the account's posts
 * passes `enabled: lookup === 'load'` to its posts query, so nothing is asked while the answer would be a 409.
 */
export function useInstagramLookup() {
  const connection = useQuery({ queryKey: ['instagram-connection'], queryFn: () => api.instagram.connection(), retry: false });
  return postsLookup(connection.isPending ? undefined : connection.isError ? null : connection.data);
}
