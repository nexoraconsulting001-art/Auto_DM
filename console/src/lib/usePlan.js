import { useQuery } from '@tanstack/react-query';
import { api } from './api/index.js';
import { PLAN_FEATURES_KEY } from './plan.js';

/**
 * billing.features for the signed-in business, as lib/plan.js reads it: undefined while loading, null when it can't be read
 * (then everything is offered and the server decides), otherwise the answer. Shared by the menu and the page guard, under the
 * key the screens that show limits already use.
 */
export function usePlanFeatures(enabled = true) {
  const query = useQuery({ queryKey: PLAN_FEATURES_KEY, queryFn: () => api.billing.features(), enabled, retry: false, staleTime: 60_000 });
  if (!enabled || query.isError) return null;
  if (query.isPending) return undefined;
  return query.data ?? null;
}
