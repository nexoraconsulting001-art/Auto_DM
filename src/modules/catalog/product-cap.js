import { ApiError } from '../../contracts/api/index.js';

/**
 * The quiet fair-use cap on a Free business's products (migration 1095). The database refuses the product that would pass it
 * (check_violation 'plan.limit_reached', detail `catalog.products`, the number in the hint); this turns that into the
 * plan refusal the API answers (403 plan.limit_reached) with the decided words.
 */
export const PRODUCT_CAP_FEATURE = 'catalog.products';
export const PRODUCT_CAP_REASON = 'product_cap';

export const isProductCap = (err) => err?.code === '23514' && /plan\.limit_reached/.test(String(err?.message ?? '')) && String(err?.detail ?? '') === PRODUCT_CAP_FEATURE;

export const productCapMessage = (cap) => `You've reached the free plan's fair-use limit of ${Number(cap).toLocaleString('en-US')} products. Move up a plan for more.`;

/** The refusal for a database error that is the cap, or null when it is anything else. */
export function productCapRefusal(err) {
  if (!isProductCap(err)) return null;
  const cap = Number.parseInt(err.hint, 10);
  return new ApiError('plan.limit_reached', productCapMessage(cap), { reason: 'plan.fair_use', feature: PRODUCT_CAP_FEATURE, limit: Number.isInteger(cap) ? cap : undefined, used: Number.isInteger(cap) ? cap : undefined });
}

/** Runs a product write; the cap becomes its plan refusal. */
export async function withProductCap(write) {
  try {
    return await write();
  } catch (err) {
    throw productCapRefusal(err) ?? err;
  }
}
