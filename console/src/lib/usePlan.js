import { useQuery } from '@tanstack/react-query';
import { SWITCHES } from '@contracts/switches.js';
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

/**
 * The switches (@contracts/switches.js) as the server has them, from billing.features' `switches`: the server's config can turn
 * one on (only tests do), as it does for the buyer pages. Until that answer is in, or when it can't be read, the switches as built.
 */
export function switchesOf(planFeatures) {
  const told = planFeatures && typeof planFeatures.switches === 'object' ? planFeatures.switches : null;
  if (!told) return SWITCHES;
  return Object.freeze(Object.fromEntries(Object.keys(SWITCHES).map((name) => [name, told[name] === true])));
}

/** switchesOf() for the signed-in business. */
export const useSwitches = () => switchesOf(usePlanFeatures());
