/**
 * The owner console's side menu, and what a page opened by its address shows when the plan or a switch keeps it out of the
 * menu. Pure: no JSX, and only lib/plan.js imported, so tests read it directly. The shell passes in what it knows (MENU-CLEANUP-2026-12-14):
 *
 *   planFeatures  billing.features' answer, or undefined while it loads, or null when it can't be read (see lib/plan.js)
 *   switches      the parts switched off for every business, one switch each: @contracts/switches.js as the server has them
 *                 (billing.features' switches, lib/usePlan.js switchesOf), or as built until that answer is in
 *   allowed       (featureName) => boolean: may this person open that feature (its `access`, from features/<name>/index.jsx)
 *   setupDone     true once every required step of the setup checklist is done
 *
 * An item's `plan` is the entitlement (plan_features) it needs, or null when every plan has it. An item with a `switch` shows
 * only while that switch is on. Labels and addresses live here; the icon, the phone's tab bar and the count come from the
 * feature's own `nav`.
 */

import { can, planLoading } from '../lib/plan.js';

/** `also`: other addresses that belong to the entry (its tabs, pages reached from it), so the menu marks it there too. */
const item = (feature, label, to, plan = null, extra = {}) => Object.freeze({ feature, label, to, plan, ...extra });

export const MENU = Object.freeze([
  Object.freeze({ group: null, items: Object.freeze([
    item('home', 'Home', '/'),
    item('setup', 'Setup checklist', '/setup', null, { untilSetupDone: true }),
  ]) }),
  Object.freeze({ group: 'Instagram', items: Object.freeze([
    item('reels', 'Reels', '/reels'),
    item('automations', 'DM automations', '/automations', 'automations'),
    item('inbox', 'Inbox', '/inbox'),
    item('activity', 'DM activity', '/activity'),
    item('whatsapp', 'WhatsApp', '/whatsapp', null, { switch: 'whatsapp' }),
    item('ai-replies', 'FAQ and AI replies', '/ai-replies', null, { switch: 'aiReplies' }),
  ]) }),
  Object.freeze({ group: 'Catalog', items: Object.freeze([
    item('catalog', 'Products', '/catalog', 'catalog', { also: ['/categories', '/imports', '/products'] }),
    item('creator', 'Creator page', '/creator-page', 'creator_page'),
    item('pages', 'Landing pages', '/pages', 'landing_pages'),
    item('leads', 'Leads', '/leads', 'lead_form'),
    item('themes', 'Shop look', '/look', 'shop_page'),
  ]) }),
  Object.freeze({ group: 'Store', items: Object.freeze([
    item('orders', 'Orders', '/orders', 'store.checkout', { also: ['/invoices'] }),
    item('returns', 'Returns', '/returns', 'store.returns'),
    item('inventory', 'Stock', '/inventory', 'store.inventory'),
    item('coupons', 'Coupons', '/coupons', 'store.coupons'),
    item('reviews', 'Reviews', '/reviews', 'store.reviews'),
    item('customers', 'Customers', '/customers', 'store.checkout', { also: ['/loyalty'] }),
    item('payments', 'Payments', '/payments', 'store.payments'),
    item('store-settings', 'Store setup', '/store-settings', 'store.checkout', { also: ['/shipping'] }),
  ]) }),
  Object.freeze({ group: 'Insights', items: Object.freeze([
    item('insights', 'Insights', '/analytics', 'analytics', { also: ['/traffic', '/explore', '/funnels', '/cohorts', '/reports', '/settings/api-keys'] }),
    item('reach-guard', 'Reach Guard', '/reach-guard', 'reach_guard', { also: ['/account-health'] }),
  ]) }),
  Object.freeze({ group: null, items: Object.freeze([
    item('settings', 'Settings', '/settings', null, { also: ['/connect', '/notifications', '/brand-kit', '/compliance', '/audit-log'] }),
    item('app-publishing', 'My app', '/my-app', null, { switch: 'myApp' }),
    item('team-feed', 'Done by Bhava team', '/team-feed', null, { switch: 'doneByBhavaTeam' }),
  ]) }),
  Object.freeze({ group: null, items: Object.freeze([
    item('referrals', 'Refer a seller', '/referrals'),
    item('billing', 'Plan and billing', '/billing'),
  ]) }),
]);

/** What the Settings page links to, in order. Each shows to whoever may open it; Devices only while its switch is on. */
export const SETTINGS_LINKS = Object.freeze([
  item('connect', 'Instagram connection', '/connect'),
  item('account', 'Your account', '/settings/account'),
  item('team', 'Team', '/settings/team'),
  item('notifications', 'Notifications', '/notifications'),
  item('brand-kit', 'Brand kit', '/brand-kit'),
  item('compliance', 'Compliance', '/compliance'),
  item('audit-log', 'Audit log', '/audit-log'),
  item('devices', 'Devices', '/settings/devices', null, { switch: 'devices' }),
]);

/**
 * Pages that are no menu entry of their own but belong to one (a tab, a page reached from another), with what they need. A
 * feature named nowhere here or in MENU needs nothing of the plan.
 */
export const PAGE_GATES = Object.freeze({
  categories: Object.freeze({ plan: 'catalog' }),
  imports: Object.freeze({ plan: 'catalog' }),
  traffic: Object.freeze({ plan: 'analytics' }),
  reports: Object.freeze({ plan: 'analytics' }),
  invoices: Object.freeze({ plan: 'store.invoices' }),
  shipping: Object.freeze({ plan: 'store.shipping' }),
  loyalty: Object.freeze({ plan: 'loyalty' }),
});

const isOn = (switches, name) => Boolean(switches) && switches[name] === true;

function shows(entry, { planFeatures, switches, allowed = () => true, setupDone = false }) {
  if (entry.switch && !isOn(switches, entry.switch)) return false;
  if (entry.untilSetupDone && setupDone) return false;
  return allowed(entry.feature) && can(planFeatures, entry.plan);
}

/** The menu for this person and plan: [{ group, items: [{ feature, label, to }] }], with empty groups left out. */
export function buildMenu(who) {
  return MENU
    .map(({ group, items }) => ({ group, items: items.filter((entry) => shows(entry, who)) }))
    .filter(({ items }) => items.length > 0);
}

/** The Settings page's links for this person: [{ feature, label, to }]. */
export function settingsLinks(who) {
  return SETTINGS_LINKS.filter((entry) => shows(entry, { ...who, planFeatures: null }));
}

/** Every entry of the menu and the Settings page, by feature name. */
const ENTRIES = new Map([...MENU.flatMap(({ items }) => items), ...SETTINGS_LINKS].map((entry) => [entry.feature, entry]));

/**
 * What a page of `feature` shows when it is opened by its address:
 *   'open'         the page
 *   'unavailable'  "not available yet": its switch is off, for every business
 *   'upgrade'      an upgrade note that links to Plan and billing: the plan doesn't include it
 *   'loading'      the plan is still being read
 * Role access is checked separately (the route's own `access`).
 */
export function pageGate(feature, { planFeatures, switches } = {}) {
  const entry = ENTRIES.get(feature) ?? PAGE_GATES[feature] ?? null;
  if (!entry) return 'open';
  // The switches come with the plan (billing.features), so a switched-off page waits for that answer before saying so.
  if (entry.switch && !isOn(switches, entry.switch)) return planLoading(planFeatures) ? 'loading' : 'unavailable';
  if (!entry.plan) return 'open';
  if (planLoading(planFeatures)) return 'loading';
  return can(planFeatures, entry.plan) ? 'open' : 'upgrade';
}

/** The menu entry the page at `pathname` belongs to (its own address, or a tab or page reached from it), or null. */
export function entryOf(pathname, menu) {
  let best = null;
  let length = 0;
  for (const { group, items } of menu) {
    for (const entry of items) {
      for (const to of [entry.to, ...(entry.also ?? [])]) {
        const hit = to === '/' ? pathname === '/' : pathname === to || pathname.startsWith(`${to}/`);
        if (hit && to.length > length) {
          best = { group, to: entry.to };
          length = to.length;
        }
      }
    }
  }
  return best;
}
