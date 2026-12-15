import { config as defaultConfig, platformSiteUrlOf } from '../../config.js';
import { referralLink } from '../../contracts/billing.js';
import { html, raw } from '../html.js';
import { safeHref } from './layout.js';

/**
 * The "Made with Bhava" badge on buyer pages (K-64, BRANDING-BY-PLAN-2026-12-15): the one place a buyer page names the platform.
 * A business whose plan, or own tenant_features row, has `badge.made_with` (Free and Automation, migration 1096) carries it on
 * every buyer page; every other business carries none. It opens the sign-up page with this business's referral code (5.20).
 *
 * The page loaders put it on what every buyer page is drawn from: loadBuyerLayout (index.js) as business.madeWith, and
 * buyerSettings (modules/brand) as settings.madeWith. The two buyer shells, buyerPage (layout.js) and storeLayout
 * (views/store.js), draw it with madeWithFooter, so a content page (the creator page, reel pages, product, category and shop
 * pages, the store home, the reels feed) can't be drawn without it.
 *
 * A utility page names the seller only: it passes `utility` to its shell with its kind from UTILITY_PAGES, the one list of
 * pages without the badge. A kind not on the list is a mistake and throws, so a test finds it. DMs never carry it.
 */
export const MADE_WITH_FEATURE = 'badge.made_with';

/** The pages that never carry the badge: sign-in and the shopper's account, orders, cart, checkout, policies, the seller's
 * privacy page, the lead form, About, the offline page and a 404. */
export const UTILITY_PAGES = Object.freeze(['sign-in', 'account', 'orders', 'cart', 'checkout', 'policy', 'seller-privacy', 'lead', 'about', 'offline', 'not-found']);

/**
 * { link } when this business carries the badge, else null. `link` is the sign-up page with this business's referral code; the
 * badge never breaks a page, so a code that can't be read leaves the plain address, and no address leaves '' (words only).
 */
export async function loadMadeWith(repos, config = defaultConfig) {
  let on = false;
  try {
    on = Boolean(await repos.entitlements.can('badge.made_with'));
  } catch {
    on = false;
  }
  if (!on) return null;
  const site = platformSiteUrlOf(config ?? defaultConfig);
  if (!site) return { link: '' };
  try {
    return { link: referralLink(site, await repos.referralCodes.code()) || site };
  } catch {
    return { link: site };
  }
}

const spark = raw('<svg width="14" height="14" viewBox="0 0 22 22" aria-hidden="true" fill="currentColor"><path d="M11 1l2.6 7.4L21 11l-7.4 2.6L11 21l-2.6-7.4L1 11l7.4-2.6z"></path></svg>');

/** The badge itself: a link when there is an https address, else words only. */
export function madeWithBadge(link = '') {
  const href = /^https:\/\//i.test(link) ? safeHref(link) : '';
  return href ? html`<a class="made-with" href="${href}" rel="noopener">${spark}Made with Bhava</a>` : html`<span class="made-with">${spark}Made with Bhava</span>`;
}

// Small and quiet, in the page's own colours (buyerPage's theme and the store's brand kit name them differently).
const MADE_WITH_CSS = [
  '.made-with-foot{display:flex;justify-content:center;margin:4px 0 0}',
  '.made-with{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 16px;border-radius:999px;background:var(--card,var(--surface,transparent));border:1px solid var(--line,rgba(0,0,0,.12));color:var(--ink,inherit);font-size:13px;font-weight:600;text-decoration:none}',
  '.made-with svg{color:var(--primary,var(--gold,currentColor))}',
  '.reels-body .made-with-foot{position:fixed;top:10px;left:10px;z-index:30;margin:0}',
  '.reels-body .made-with{min-height:32px;padding:0 12px;font-size:12px;background:rgba(0,0,0,.45);color:#fff;border-color:rgba(255,255,255,.25)}',
].join('');

/**
 * What a buyer shell puts in its footer: the badge for a business that carries it (`madeWith` from loadMadeWith), else ''.
 * `utility` is a utility page's kind (UTILITY_PAGES): no badge.
 */
export function madeWithFooter(madeWith, utility = '') {
  if (utility) {
    if (!UTILITY_PAGES.includes(utility)) throw new Error(`Not a utility page kind: ${utility}`);
    return '';
  }
  if (!madeWith) return '';
  return html`<style>${raw(MADE_WITH_CSS)}</style><div class="made-with-foot">${madeWithBadge(madeWith.link)}</div>`;
}
