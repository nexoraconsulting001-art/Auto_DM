/**
 * What this business's plan includes, read from billing.features: { plan, features: { [feature]: { on, limit } } }, the
 * plan with the business's own overrides and add-ons already applied by the server. Pure, so tests read it without a browser.
 *
 * `planFeatures` is one of three things:
 *   undefined  still loading: nothing that needs the plan is offered yet
 *   null       could not be read (offline, refused): everything is offered and the server decides, as it does anyway
 *   an object  billing.features' answer
 */
export const PLAN_FEATURES_KEY = Object.freeze(['billing', 'features']);

export const planLoading = (planFeatures) => planFeatures === undefined;
export const planKnown = (planFeatures) => Boolean(planFeatures && typeof planFeatures.features === 'object' && planFeatures.features);

/** Does the plan include `feature`? Unknown (null) answers yes, loading answers no, and a feature of no plan (null) is always yes. */
export function can(planFeatures, feature) {
  if (!feature) return true;
  if (planLoading(planFeatures)) return false;
  if (!planKnown(planFeatures)) return true;
  return planFeatures.features[feature]?.on === true;
}

/** The plan's limit of `feature`: a number, null for no limit, or 0 when it is not included. Unknown answers null. */
export function limit(planFeatures, feature) {
  if (!planKnown(planFeatures)) return null;
  const entry = planFeatures.features[feature];
  if (!entry?.on) return 0;
  return Number.isInteger(entry.limit) ? entry.limit : null;
}

/** The name a seller knows a plan by (the plans table's names), never its code: "Store", not "t3". */
const PLAN_NAMES = Object.freeze({ free: 'Free', t1: 'Automation', t2: 'Catalog', t3: 'Store', t4: 'Android app', t5: 'iOS app' });
export const planName = (code) => PLAN_NAMES[code] ?? '';

/**
 * Did the server refuse this because of the plan? A 403 with a plan code (plan.feature_off, plan.limit_reached) or a plan reason
 * ('plan', 'plan.not_included', 'plan.fair_use'): the same test as src/contracts/api/plan.js isPlanRefusal, written out here
 * because the console imports nothing of the contract but its plain access rules and switches (home-free-plan.test.js keeps the
 * two equal). A screen shows it as an upgrade note or leaves the card out, never as a failure. No answer at all is status 0.
 */
export const planRefused = (error) => error?.status === 403
  && (error.code === 'plan.feature_off' || error.code === 'plan.limit_reached' || /^plan(\.|$)/.test(String(error.reason ?? '')));
