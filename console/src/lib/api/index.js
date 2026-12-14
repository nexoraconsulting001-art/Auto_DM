import { createApiClient } from '@bhava/api-client';
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { confirmFresh } from '../fresh-gate.js';
import { signupPendingTarget } from '../signup-pending.js';

export { ApiError, allPages } from '@bhava/api-client';

export const SESSION_KEY = ['session'];

const worthRetrying = (error) => error?.status === 0 || (error?.status >= 500 && error?.status !== 501);

/** A held sign-up (403 signup.pending) opens the sign-up screen instead of showing an error (lib/signup-pending.js). */
function toSignupIfPending(error) {
  if (typeof window === 'undefined') return;
  const target = signupPendingTarget(error, window.location.pathname);
  if (target) window.location.replace(target);
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: toSignupIfPending }),
  mutationCache: new MutationCache({ onError: toSignupIfPending }),
  defaultOptions: {
    queries: { retry: (failures, error) => failures < 2 && worthRetrying(error), refetchOnWindowFocus: false },
  },
});

/**
 * The one client the console uses. A session that ends mid-use sends the person back to sign-in. A fresh route refused
 * with `reauth_required` opens the one re-auth sheet (lib/fresh-gate.js) and, once confirmed, is sent again.
 */
export const api = createApiClient({
  onUnauthorized: () => queryClient.setQueryData(SESSION_KEY, null),
  onReauthRequired: () => confirmFresh(),
});
