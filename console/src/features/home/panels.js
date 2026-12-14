/**
 * Which cards Home shows, and which numbers its numbers card shows, for this person and plan (HOME-FREE-PLAN-2026-12-14). Pure,
 * so tests read it without a browser. A card is shown only to someone the API would answer (`allowed(key)`, the access each card
 * needs lives beside it in HomePage.jsx) on a plan that includes
 * what it is about (`plan`, an entitlement as in shell/menu.js), so Home never asks for, say, the orders of a business with no
 * store. `planFeatures` is as lib/plan.js reads it: undefined while loading, null when it can't be read, else billing.features.
 */
import { can } from '../../lib/plan.js';

/** The checkout is what makes orders, revenue and payments to confirm (the menu's Orders entry needs the same). */
export const STORE_FEATURE = 'store.checkout';

export const HOME_PANELS = Object.freeze([
  Object.freeze({ key: 'setup', plan: null }),
  Object.freeze({ key: 'stats', plan: 'analytics' }),
  Object.freeze({ key: 'reels', plan: null }),
  Object.freeze({ key: 'orders', plan: STORE_FEATURE }),
  Object.freeze({ key: 'activity', plan: null }),
]);

/** The keys of the cards to show, in order. */
export function homePanels({ planFeatures, allowed }) {
  return HOME_PANELS.filter((panel) => allowed(panel.key) && can(planFeatures, panel.plan)).map((panel) => panel.key);
}

/** Does this plan sell through a store (orders, revenue, payments to confirm)? */
export const hasStore = (planFeatures) => can(planFeatures, STORE_FEATURE);

/** The tiles of the numbers card, in order: DMs and store visits on every plan, orders and revenue with a store. */
export function statTiles(planFeatures) {
  return hasStore(planFeatures) ? ['dms', 'visits', 'orders', 'revenue'] : ['dms', 'visits'];
}
