import { can, planKnown } from '../../lib/plan.js';

/**
 * What the owner of a plan with the simple buyer pages (no `landing_pages`: Free and Automation) is offered, read from
 * billing.features and never from the plan's name. Pure, so tests read it without a browser.
 */

/** True when the plan has the simple buyer pages, so the owner is offered a look at them. */
export const previewOffered = (planFeatures) => planKnown(planFeatures) && !can(planFeatures, 'landing_pages');

/**
 * "See what buyers see": the business's creator (link-in-bio) page when it is on, else a live reel page opened as a preview
 * (?preview=1, so it is not counted as a visit). Null when the plan has its own pages to open, or there is nothing to show yet.
 *   creator  creator.get's answer: { enabled, url }
 *   reels    reels.list items: { active, storeUrl }
 */
export function buyerPreview(planFeatures, { creator = null, reels = [] } = {}) {
  if (!previewOffered(planFeatures)) return null;
  if (creator?.enabled && /^https?:\/\//.test(creator.url ?? '')) return { href: creator.url, label: 'Your link-in-bio page' };
  const reel = (reels ?? []).find((item) => item.active && /^https?:\/\//.test(item.storeUrl ?? ''));
  if (!reel) return null;
  const url = new URL(reel.storeUrl);
  url.search = '';
  url.searchParams.set('preview', '1');
  return { href: url.toString(), label: 'A reel page' };
}

/**
 * True when a product needs its own web link to have a button on the buyer pages: the plan has no in-Bhava product page
 * (`product_page`, Catalog and up) and the product has no link. False while the plan is loading or unknown.
 */
export function needsWebLink(planFeatures, product) {
  if (!planKnown(planFeatures) || can(planFeatures, 'product_page')) return false;
  return !String(product?.externalUrl ?? '').trim();
}

export const WEB_LINK_HINT = 'Buyers on your plan tap through to your own website. Without a link this product shows with no button.';
