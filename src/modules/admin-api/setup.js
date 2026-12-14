import { forAccount } from '../../instagram.js';
import { SETTING_DEFAULTS } from '../../repos/settings.js';

/**
 * The plan feature each checklist step needs (PAGE-SWEEP-2026-12-14): a step about something the plan does not include is left
 * out, so a business with no store is never asked to set one up or to get its first order. A step not named here (Connect
 * Instagram) is on every plan. Features, never plan names, as everywhere else (entitlements).
 */
export const CHECKLIST_FEATURES = Object.freeze({
  store_details: 'store.checkout',
  products: 'catalog',
  reel: 'reel.products',
  comment: 'triggers.comment',
  order: 'store.checkout',
});

/** The Instagram connection check and the "set up your store" checklist, shared by the API and the old admin pages. */
export function createSetupChecks({ repos, ig }) {
  /** The Instagram client for this business's connected account, or null when it has none. */
  async function igClient() {
    const account = await repos.igAccounts.current();
    return account ? forAccount(ig, account) : null;
  }

  /**
   * { connected, username } from the stored connection: an active account with a token. A token Instagram refuses counts as not
   * connected once anything that uses it is refused (the token keeper, the insights poller, the media list and the send gate all
   * mark the account), so opening Home never calls Meta (e2e N-01).
   */
  async function instagramStatus() {
    const account = await repos.igAccounts.current();
    return account ? { connected: true, username: String(account.username ?? '') } : { connected: false, username: '' };
  }

  /**
   * The checklist for this business. `can(feature)` answers whether its plan includes a feature (repos.entitlements.can); without
   * it, as when the plan can't be read, every step is listed and the server's own checks decide, as they do anyway.
   */
  async function setupChecklist(settings, kit, stats, reels, can = null) {
    const comments = await repos.activity.count();
    const storeChanged = settings.store_name !== SETTING_DEFAULTS.store_name || Boolean(kit.logoUrl);
    const steps = [
      { key: 'instagram', title: 'Connect Instagram', text: 'Connect your Instagram account so comments can be answered with a DM.', done: (await instagramStatus()).connected, href: '/admin/settings', action: 'Check connection' },
      { key: 'store_details', title: 'Add your store details', text: 'Store name, logo, WhatsApp number and delivery fee.', done: storeChanged, href: '/admin/settings', action: 'Open settings' },
      { key: 'products', title: 'Add products', text: 'Photos, price and MRP. Group them into categories for the shop.', done: stats.products > 0, href: '/admin/products/new', action: 'Add a product' },
      { key: 'reel', title: 'Set up your first reel store', text: 'Pick a reel, choose its products and the keyword people comment.', done: reels.length > 0, href: '/admin/reels', action: 'Choose a reel' },
      { key: 'comment', title: 'Receive a comment', text: 'Comment your keyword on the reel from another account. The DM shows up in DM activity.', done: comments > 0, href: '/admin/activity', action: 'See DM activity' },
      { key: 'order', title: 'Get your first order', text: 'Share your store link. Orders land in Orders for you to confirm.', done: stats.orders > 0, href: '/', action: 'Open your store' },
    ];
    const included = await Promise.all(steps.map((step) => (can && CHECKLIST_FEATURES[step.key] ? can(CHECKLIST_FEATURES[step.key]) : true)));
    return { dismissed: settings.checklist_dismissed === '1', steps: steps.filter((_, i) => included[i]) };
  }

  return { igClient, instagramStatus, setupChecklist };
}
