// MENU-CLEANUP-2026-12-14: the owner console's side menu, by plan. What shows is read from billing.features (the plan's
// entitlements, as the server answers them) through console/src/shell/menu.js, a pure module, so these tests need no browser.
// Also: a page left out of the menu, opened by its address, shows an upgrade note or "not available yet" and never the page;
// the one Products is the catalog's full form; and the WhatsApp switch hides the Order on WhatsApp button everywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SWITCHES, SWITCH_NAMES, switchSet, switchedOn } from '../../../src/contracts/api/switches.js';
import { MENU, PAGE_GATES, SETTINGS_LINKS, buildMenu, entryOf, pageGate, settingsLinks } from '../../../console/src/shell/menu.js';
import { can, limit } from '../../../console/src/lib/plan.js';
import * as catalogForm from '../../../console/src/features/catalog/form.js';
import * as phase0Form from '../../../console/src/features/products/form.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

// The plan ladder (migrations 004, 206, 307, 416, 700) with the new limits: Free and Automation include `catalog`. Written out
// as billing.features answers it, { plan, features: { name: { on, limit } } }, every feature named on every plan.
const LADDER = {
  free: ['triggers.comment', 'links.two_tap', 'creator_page', 'analytics', 'reach_guard', 'owner_app', 'theme_presets', 'staff.seats', 'automations', 'dms.monthly', 'insights.days', 'reel.products', 'catalog'],
  t1: ['links.one_tap', 'facebook', 'brand_kit', 'custom_domain'],
  t2: ['landing_pages', 'shop_page', 'link_in_bio', 'lead_form', 'report.monthly', 'traffic.pages', 'reports.scheduled', 'reporting.api', 'tags.pixels', 'catalog.import', 'whatsapp_order', 'category_sequences', 'service.performance_report'],
  t3: ['triggers.story_dm', 'store.checkout', 'store.payments', 'store.shipping', 'store.inventory', 'store.invoices', 'store.reviews', 'store.wishlist', 'store.returns', 'shopify.sync', 'traffic.commerce', 'store.coupons', 'store.cart_reminders', 'store.order_alerts', 'store.accounts', 'store.shared_signin'],
  t4: ['loyalty', 'app.android'],
  t5: ['app.ios'],
};
const ADDONS = ['ai_replies', 'whatsapp_automation'];
const ORDER = ['free', 't1', 't2', 't3', 't4', 't5'];
const EVERY = [...Object.values(LADDER).flat(), ...ADDONS];
function planFeatures(plan, { on = [] } = {}) {
  const included = new Set([...ORDER.slice(0, ORDER.indexOf(plan) + 1).flatMap((code) => LADDER[code]), ...on]);
  const limits = { automations: plan === 'free' ? 3 : null, 'reel.products': ['free', 't1'].includes(plan) ? 1 : 20 };
  return { plan, features: Object.fromEntries(EVERY.map((name) => [name, { on: included.has(name), limit: included.has(name) ? limits[name] ?? null : 0 }])) };
}
const FREE = planFeatures('free');
const AUTOMATION = planFeatures('t1');
const CATALOG = planFeatures('t2');
const STORE = planFeatures('t3');
const EVERYTHING = planFeatures('t5', { on: ADDONS });

const owner = { switches: SWITCHES, allowed: () => true, setupDone: false };
const labels = (menu) => menu.flatMap(({ items }) => items.map((item) => item.label));
const groups = (menu) => Object.fromEntries(menu.map(({ group, items }) => [group ?? '-', items.map((item) => item.label)]).filter(([group]) => group !== '-'));
const menuFor = (plan, who = {}) => buildMenu({ ...owner, planFeatures: plan, ...who });

const BASE = ['Home', 'Setup checklist', 'Reels', 'DM automations', 'Inbox', 'DM activity', 'Products', 'Creator page', 'Insights', 'Reach Guard', 'Settings', 'Refer a seller', 'Plan and billing'];
const CATALOG_ONLY = ['Landing pages', 'Leads', 'Shop look'];
const STORE_ITEMS = ['Orders', 'Returns', 'Stock', 'Coupons', 'Reviews', 'Customers', 'Payments', 'Store setup'];
const ALWAYS_HIDDEN = ['WhatsApp', 'FAQ and AI replies', 'My app', 'Devices', 'Done by Bhava team'];

test('the entitlement helpers read billing.features: can() and limit(), loading offers nothing, unknown offers everything', () => {
  assert.equal(can(FREE, 'catalog'), true);
  assert.equal(can(FREE, 'store.checkout'), false);
  assert.equal(can(undefined, 'store.checkout'), false, 'still loading');
  assert.equal(can(null, 'store.checkout'), true, 'could not be read: the server decides');
  assert.equal(can(FREE, null), true, 'a part of no plan');
  assert.equal(limit(FREE, 'automations'), 3);
  assert.equal(limit(STORE, 'automations'), null, 'no limit');
  assert.equal(limit(FREE, 'store.checkout'), 0, 'not included');
});

test('Free: the Instagram tools, Products, Creator page and Insights, with no Catalog+ pages and no Store', () => {
  const menu = menuFor(FREE);
  assert.deepEqual(labels(menu), BASE);
  assert.deepEqual(groups(menu), {
    Instagram: ['Reels', 'DM automations', 'Inbox', 'DM activity'],
    Catalog: ['Products', 'Creator page'],
    Insights: ['Insights', 'Reach Guard'],
  });
});

test('Automation: the same menu as Free (the lead form is an add-on there)', () => {
  assert.deepEqual(labels(menuFor(AUTOMATION)), BASE);
  const withLeads = planFeatures('t1', { on: ['lead_form'] });
  assert.ok(labels(menuFor(withLeads)).includes('Leads'), 'an add-on that turns lead_form on brings Leads, with no code change');
});

test('Catalog: adds Landing pages, Leads and Shop look, and still no Store', () => {
  const menu = menuFor(CATALOG);
  assert.deepEqual(groups(menu).Catalog, ['Products', 'Creator page', ...CATALOG_ONLY]);
  assert.equal(groups(menu).Store, undefined);
  for (const label of STORE_ITEMS) assert.ok(!labels(menu).includes(label), label);
});

test('Store: the whole menu, in its groups and order', () => {
  const menu = menuFor(STORE);
  assert.deepEqual(menu.map(({ group }) => group), [null, 'Instagram', 'Catalog', 'Store', 'Insights', null, null]);
  assert.deepEqual(groups(menu), {
    Instagram: ['Reels', 'DM automations', 'Inbox', 'DM activity'],
    Catalog: ['Products', 'Creator page', 'Landing pages', 'Leads', 'Shop look'],
    Store: STORE_ITEMS,
    Insights: ['Insights', 'Reach Guard'],
  });
  assert.deepEqual(labels(menu).slice(-3), ['Settings', 'Refer a seller', 'Plan and billing']);
});

test('the menu follows the entitlements, never a plan name: the same plan code with other features shows other items', () => {
  const freeWithStore = { plan: 'free', features: STORE.features };
  assert.deepEqual(groups(menuFor(freeWithStore)).Store, STORE_ITEMS);
  const storeWithout = { plan: 't3', features: { ...STORE.features, 'store.coupons': { on: false, limit: 0 } } };
  assert.ok(!labels(menuFor(storeWithout)).includes('Coupons'), 'a business whose override takes one part away loses that item');
  const source = read('console/src/shell/menu.js');
  for (const code of ["'free'", "'t1'", "'t2'", "'t3'", "'t4'", "'t5'"]) assert.ok(!source.includes(code), `menu.js names the plan ${code}`);
  const shell = read('console/src/shell/AppShell.jsx');
  assert.match(shell, /usePlanFeatures\(\)/, 'the shell reads billing.features');
  // The switches as the server has them (billing.features' switches, CI-FIX-PIECE-C-2026-12-14), as built until that answer is in.
  assert.match(shell, /buildMenu\(\{ planFeatures, switches: switchesOf\(planFeatures\), allowed, setupDone \}\)/);
  assert.match(read('console/src/lib/usePlan.js'), /api\.billing\.features\(\)/);
});

test('the always-hidden items are hidden on every plan, each behind its own switch, and come back when it is turned on', () => {
  assert.deepEqual(SWITCH_NAMES, ['whatsapp', 'aiReplies', 'myApp', 'devices', 'doneByBhavaTeam']);
  for (const name of SWITCH_NAMES) assert.equal(SWITCHES[name], false, `${name} is off`);
  assert.ok(Object.isFrozen(SWITCHES));
  for (const plan of [FREE, AUTOMATION, CATALOG, STORE, EVERYTHING, null, undefined]) {
    const shown = [...labels(menuFor(plan)), ...settingsLinks({ ...owner }).map((link) => link.label)];
    for (const label of ALWAYS_HIDDEN) assert.ok(!shown.includes(label), `${label} on ${plan?.plan ?? String(plan)}`);
  }
  const bySwitch = Object.fromEntries([...MENU.flatMap(({ items }) => items), ...SETTINGS_LINKS].filter((entry) => entry.switch).map((entry) => [entry.label, entry.switch]));
  assert.deepEqual(bySwitch, { WhatsApp: 'whatsapp', 'FAQ and AI replies': 'aiReplies', 'My app': 'myApp', 'Done by Bhava team': 'doneByBhavaTeam', Devices: 'devices' });
  for (const [label, name] of Object.entries(bySwitch)) {
    const switches = { ...SWITCHES, [name]: true };
    const shown = [...labels(menuFor(EVERYTHING, { switches })), ...settingsLinks({ ...owner, switches }).map((link) => link.label)];
    assert.ok(shown.includes(label), `${label} comes back with its switch`);
    for (const other of ALWAYS_HIDDEN.filter((l) => l !== label)) assert.ok(!shown.includes(other), `${other} stays hidden when only ${name} is on`);
  }
});

test('Refer a seller and Plan and billing show on every plan, side by side, whatever is known of the plan', () => {
  for (const plan of [FREE, AUTOMATION, CATALOG, STORE, EVERYTHING, null, undefined]) {
    const all = labels(menuFor(plan));
    const at = all.indexOf('Refer a seller');
    assert.ok(at >= 0, `Refer a seller on ${plan?.plan ?? String(plan)}`);
    assert.equal(all[at + 1], 'Plan and billing', 'Refer a seller sits next to Plan and billing');
  }
  const referral = MENU.flatMap(({ items }) => items).find((entry) => entry.feature === 'referrals');
  assert.equal(referral.plan, null, 'no plan needed');
  assert.equal(referral.switch, undefined);
});

test('while the plan loads only what every plan has shows; when it can\'t be read everything but the switched-off items shows', () => {
  assert.deepEqual(labels(menuFor(undefined)), ['Home', 'Setup checklist', 'Reels', 'Inbox', 'DM activity', 'Settings', 'Refer a seller', 'Plan and billing']);
  const unknown = labels(menuFor(null));
  for (const label of [...BASE, ...CATALOG_ONLY, ...STORE_ITEMS]) assert.ok(unknown.includes(label), label);
});

test('who may open what still decides, and the setup checklist leaves the menu once setup is done', () => {
  const staff = labels(menuFor(STORE, { allowed: (name) => ['home', 'orders', 'returns', 'reels', 'settings', 'referrals'].includes(name) }));
  assert.deepEqual(staff, ['Home', 'Reels', 'Orders', 'Returns', 'Settings', 'Refer a seller']);
  assert.ok(!labels(menuFor(STORE, { setupDone: true })).includes('Setup checklist'));
  assert.equal(labels(menuFor(STORE, { setupDone: true }))[0], 'Home');
  const shell = read('console/src/shell/AppShell.jsx');
  assert.match(shell, /progress\(setup\.data\)\.next === null/, 'done is every required step done, as the checklist page counts it');
});

test('Settings is one item; its page links to the settings pages; Categories, Traffic and Reports are tabs, not menu entries', () => {
  const all = labels(menuFor(STORE));
  for (const label of ['Instagram connection', 'Your account', 'Team', 'Notifications', 'Brand kit', 'Compliance', 'Audit log', 'Categories', 'Traffic', 'Reports', 'Catalog']) {
    assert.ok(!all.includes(label), `${label} is not a menu entry`);
  }
  assert.equal(all.filter((label) => label === 'Settings').length, 1);
  assert.deepEqual(settingsLinks(owner).map(({ label, to }) => [label, to]), [
    ['Instagram connection', '/connect'], ['Your account', '/settings/account'], ['Team', '/settings/team'], ['Notifications', '/notifications'],
    ['Brand kit', '/brand-kit'], ['Compliance', '/compliance'], ['Audit log', '/audit-log'],
  ]);
  assert.deepEqual(settingsLinks({ ...owner, allowed: (name) => name === 'account' }).map(({ label }) => label), ['Your account'], 'each link shows to whoever may open it');
  const page = read('console/src/features/settings/SettingsPage.jsx');
  assert.match(page, /const switches = useSwitches\(\);\n\s+const links = settingsLinks\(\{ switches,/);
  assert.match(page, /\{allowed\(MANAGERS\) && <StoreSettings \/>\}/, 'the store form, and its settings.get, only for owners and managers');
  assert.ok(catalogForm.CATALOG_TABS.some(([to, label]) => to === '/categories' && label === 'Categories'), 'Categories is a tab of Products');
  assert.match(read('console/src/features/categories/CategoriesPage.jsx'), /<AreaTabs label="Catalog pages" tabs=\{CATALOG_TABS\} current="\/categories" \/>/);
  const insights = read('console/src/features/insights/shared/ui.jsx');
  for (const area of ["{ to: '/analytics', label: 'Instagram'", "{ to: '/traffic', label: 'Traffic'", "{ to: '/reports', label: 'Reports'"]) assert.ok(insights.includes(area), area);
  for (const tabs of ['InsightsTabs', 'TrafficTabs', 'ReportTabs']) assert.match(insights, new RegExp(`export const ${tabs} = \\(\\) => <><AreaTabs />`), `${tabs} shows the Insights areas`);
  // Opening a tab marks its menu entry.
  const menu = menuFor(STORE);
  assert.deepEqual(entryOf('/traffic/tags', menu), { group: 'Insights', to: '/analytics' });
  assert.deepEqual(entryOf('/settings/api-keys', menu), { group: 'Insights', to: '/analytics' });
  assert.deepEqual(entryOf('/categories/4', menu), { group: 'Catalog', to: '/catalog' });
  assert.deepEqual(entryOf('/settings/team', menu), { group: null, to: '/settings' });
  assert.equal(entryOf('/', menu).to, '/');
});

test('the direct-link guard: a page the plan leaves out shows the upgrade note, a switched-off page "not available yet"', () => {
  const at = (feature, plan) => pageGate(feature, { planFeatures: plan, switches: SWITCHES });
  for (const feature of ['orders', 'returns', 'inventory', 'coupons', 'reviews', 'customers', 'payments', 'store-settings', 'invoices', 'shipping']) {
    assert.equal(at(feature, FREE), 'upgrade', `${feature} on Free`);
    assert.equal(at(feature, CATALOG), 'upgrade', `${feature} on Catalog`);
    assert.equal(at(feature, STORE), 'open', `${feature} on Store`);
  }
  for (const feature of ['pages', 'leads', 'themes']) {
    assert.equal(at(feature, AUTOMATION), 'upgrade', `${feature} on Automation`);
    assert.equal(at(feature, CATALOG), 'open', `${feature} on Catalog`);
  }
  for (const feature of ['catalog', 'categories', 'imports', 'creator', 'insights', 'traffic', 'reports', 'reach-guard', 'reels', 'automations', 'settings', 'referrals', 'billing', 'home', 'account']) {
    assert.equal(at(feature, FREE), 'open', `${feature} on Free`);
  }
  assert.equal(at('loyalty', STORE), 'upgrade');
  assert.equal(at('loyalty', planFeatures('t4')), 'open');
  for (const feature of ['whatsapp', 'ai-replies', 'app-publishing', 'devices', 'team-feed']) {
    for (const plan of [FREE, STORE, EVERYTHING, null]) assert.equal(at(feature, plan), 'unavailable', `${feature}`);
  }
  assert.equal(pageGate('whatsapp', { planFeatures: EVERYTHING, switches: { ...SWITCHES, whatsapp: true } }), 'open', 'its switch brings it back');
  assert.equal(at('orders', undefined), 'loading');
  assert.equal(at('devices', undefined), 'loading', 'the switches come with the plan: a switched-off page waits for them before saying so');
  assert.equal(at('orders', null), 'open', 'unknown: the page opens and the server decides');
  // Every page of the console goes through the guard, and the guard never renders the page it refuses.
  const app = read('console/src/App.jsx');
  assert.match(app, /<Allowed access=\{feature\.access\}><PlanGate feature=\{feature\.name\}>\{route\.element\}<\/PlanGate><\/Allowed>/);
  const gate = app.slice(app.indexOf('function PlanGate'), app.indexOf('function NotFound'));
  assert.match(gate, /pageGate\(feature, \{ planFeatures, switches: switchesOf\(planFeatures\) \}\)/);
  assert.match(gate, /if \(gate === 'open'\) return children;/);
  assert.equal(gate.split('children').length - 1, 2, 'children is rendered only when open');
  assert.match(gate, /<EmptyState title="This isn’t available yet">/);
  assert.match(gate, /<EmptyState title=\{PLAN_REFUSAL_TITLE\} action=\{owner \? <Button as=\{Link\} to=\{UPGRADE_PATH\}>See plans<\/Button>/);
  assert.match(read('console/src/features/billing/contract.js'), /export const UPGRADE_PATH = '\/billing';/);
  // Each gate names a real feature, and each item a real feature with a menu icon.
  const folders = fs.readdirSync(path.join(repoRoot, 'console/src/features'));
  for (const name of [...Object.keys(PAGE_GATES), ...SETTINGS_LINKS.map((entry) => entry.feature)]) assert.ok(folders.includes(name), name);
  for (const { feature, to } of MENU.flatMap(({ items }) => items)) {
    assert.match(read(`console/src/features/${feature}/index.jsx`), new RegExp(`nav: \\{ to: '${to.replace(/\//g, '\\/')}'`), `${feature} has its menu entry's icon`);
  }
});

test('it fits a laptop screen (about 768px tall) without scrolling: one group open at a time', () => {
  const css = read('console/src/design/components.css');
  const rule = (selector) => css.slice(css.indexOf(`${selector} {`), css.indexOf('}', css.indexOf(`${selector} {`)));
  assert.match(rule('.sidenav-seller .sidenav-link'), /min-height: 30px/);
  assert.match(rule('.sidenav-heading'), /min-height: 26px/);
  assert.match(read('console/src/shell/AppShell.jsx'), /\{open === group && <ul className="sidenav-sublist">/, 'only the open group lists its items');
  for (const plan of [FREE, CATALOG, STORE, EVERYTHING]) {
    const menu = menuFor(plan);
    const loose = menu.filter(({ group }) => !group).reduce((n, { items }) => n + items.length, 0);
    const headings = menu.filter(({ group }) => group).length;
    const biggest = Math.max(...menu.filter(({ group }) => group).map(({ items }) => items.length));
    // Rows of 30px with 1px between, headings of 26px; the logo, workspace, sign-out, padding and gaps take about 160px.
    const height = loose * 31 + headings * 27 + biggest * 31 + 160;
    assert.ok(height <= 700, `${plan.plan}: about ${height}px, and a 768px screen shows about 700 below the browser's own bars`);
  }
});

test('one Products: the menu opens the catalog\'s full form, and the Phase 0 addresses open the same product there', () => {
  const entry = MENU.flatMap(({ items }) => items).find((item) => item.label === 'Products');
  assert.deepEqual({ feature: entry.feature, to: entry.to }, { feature: 'catalog', to: '/catalog' });
  for (const plan of [FREE, AUTOMATION, CATALOG, STORE]) assert.ok(labels(menuFor(plan)).includes('Products'), plan.plan);
  const products = read('console/src/features/products/index.jsx');
  assert.doesNotMatch(products, /nav:/, 'the Phase 0 editor has no menu entry');
  for (const route of ['products', 'products/new', 'products/:id']) assert.ok(products.includes(`{ path: '${route}', element: <ToCatalog`), route);
  const to = read('console/src/features/products/ToCatalog.jsx');
  assert.match(to, /<Navigate to=\{id === undefined \? to : `\/catalog\/\$\{encodeURIComponent\(id\)\}`\} replace \/>/);
  assert.match(products, /path: 'products\/new', element: <ToCatalog to="\/catalog\/new" \/>/);
  assert.match(read('console/src/features/home/checklist.js'), /to: '\/catalog\/new'/);
  assert.match(read('console/src/features/reels/ProductPicker.jsx'), /<Link to="\/catalog\/new">/);
});

test('both product editors write the same product: whatever the Phase 0 form saved, the catalog form keeps and saves back', () => {
  // A product saved by the Phase 0 form, as products.get answers it (the server turns its option list into options and variants).
  const phase0 = phase0Form.formToProduct({ ...phase0Form.EMPTY_PRODUCT, name: 'Brass Lamp', description: 'Hand made.', price: '1299', mrp: '1999', images: ['/media/1.jpg', '/media/2.jpg'], optionLabel: 'Size', optionValues: 'S, M', stock: '4', featured: true, categoryIds: [3] }).body;
  const saved = {
    ...phase0, id: 9, slug: 'brass-lamp', externalUrl: '', inStock: true, tags: [], whatsappOrder: null, gallery: phase0.images.map((url, i) => ({ id: 70 + i, url, alt: '' })),
    options: [{ name: 'Size', values: ['S', 'M'] }],
    variants: ['S', 'M'].map((value) => ({ optionValues: [value], sku: '', pricePaise: phase0.pricePaise, mrpPaise: phase0.mrpPaise, inStock: true, imageId: null })),
  };
  const form = catalogForm.productToForm(saved);
  const { body, errors } = catalogForm.formToProduct(form);
  assert.equal(errors, undefined);
  // Every field the Phase 0 form writes, the catalog form writes with the same value (its option list as options).
  for (const key of Object.keys(phase0).filter((k) => !['optionLabel', 'optionValues'].includes(k))) assert.deepEqual(body[key], phase0[key], key);
  assert.deepEqual(body.options, [{ name: phase0.optionLabel, values: phase0.optionValues }]);
  // Opened and saved with nothing changed, nothing is sent: no field is lost or overwritten.
  assert.deepEqual(catalogForm.changedFields(catalogForm.formToProduct(catalogForm.productToForm(saved)).body, body), {});

  // And a product made in the catalog form (web link, tags, alt texts, WhatsApp answer) keeps all of it through the same round trip.
  const full = { ...saved, externalUrl: 'https://shop.example/lamp', tags: ['festive'], whatsappOrder: false, inStock: false, stock: 0, options: [], variants: [{ optionValues: [], sku: 'LAMP-1', pricePaise: 129900, mrpPaise: 199900, inStock: false, imageId: null }], gallery: [{ id: 70, url: '/media/1.jpg', alt: 'The lamp, lit' }, { id: 71, url: '/media/2.jpg', alt: '' }] };
  const again = catalogForm.formToProduct(catalogForm.productToForm(full)).body;
  assert.deepEqual(
    { externalUrl: again.externalUrl, tags: again.tags, whatsappOrder: again.whatsappOrder, images: again.images, imageAlts: again.imageAlts, pricePaise: again.pricePaise, mrpPaise: again.mrpPaise, sku: again.variants[0].sku, inStock: again.inStock, categoryIds: again.categoryIds },
    { externalUrl: 'https://shop.example/lamp', tags: ['festive'], whatsappOrder: false, images: ['/media/1.jpg', '/media/2.jpg'], imageAlts: ['The lamp, lit', ''], pricePaise: 129900, mrpPaise: 199900, sku: 'LAMP-1', inStock: false, categoryIds: [3] },
  );
});

test('the WhatsApp switch: off for everyone, read by the console and the server from one place', () => {
  assert.equal(switchedOn('whatsapp'), false);
  assert.equal(switchedOn('whatsapp', { whatsapp: true }), true, 'only a caller\'s own set (tests) turns it on');
  assert.equal(switchedOn('nonsense', { nonsense: true }), false, 'an unknown switch is off');
  assert.doesNotMatch(read('src/contracts/api/switches.js'), /^import /m, 'plain data the console can load');
  const form = read('console/src/features/catalog/ProductForm.jsx');
  assert.match(form, /import \{ switchesOf, usePlanFeatures \} from '\.\.\/\.\.\/lib\/usePlan\.js';/);
  assert.match(form, /\{switchesOf\(planFeatures\)\.whatsapp && \(\n\s+<SelectField label="Order on WhatsApp button"/, 'the product field hides with the switch');
  const pageSettings = read('console/src/features/pages/PageSettingsPage.jsx');
  assert.match(pageSettings, /const switches = useSwitches\(\);/);
  assert.match(pageSettings, /\{switches\.whatsapp && \(\n\s+<Panel title="Order on WhatsApp">/, 'and so does the page setting');
  // The console reads the switches from @contracts/switches.js, as the server has them (billing.features), falling back to them as built.
  const usePlan = read('console/src/lib/usePlan.js');
  assert.match(usePlan, /import \{ SWITCHES \} from '@contracts\/switches\.js';/);
  assert.match(usePlan, /if \(!told\) return SWITCHES;/);
  assert.deepEqual(switchSet(), SWITCHES, 'billing.features tells the switches as built when the server sets none');
  assert.deepEqual(switchSet({ whatsapp: true, nonsense: true }), { ...SWITCHES, whatsapp: true }, 'a server\'s own set (tests) turns one on; an unknown name is left out');
  assert.match(read('src/modules/entitlements/index.js'), /'billing\.features': async \(\) => \(\{ \.\.\.\(await ctx\.repos\.entitlements\.all\(\)\), switches: switchSet\(ctx\.config\?\.switches\) \}\)/);
  const routes = read('src/modules/pages/routes.js');
  assert.match(routes, /import \{ switchedOn \} from '\.\.\/\.\.\/contracts\/api\/switches\.js';/);
  assert.match(routes, /switchedOn\('whatsapp', config\.switches\) && repos\.entitlements\.can\('whatsapp_order'\)/, 'the buyer page draws the button only with the switch on');
});

test('the menu names the plan the way the seller knows it, never by its code', async () => {
  const { planName } = await import('../../../console/src/lib/plan.js');
  assert.deepEqual(['free', 't1', 't2', 't3'].map(planName), ['Free', 'Automation', 'Catalog', 'Store']);
  assert.equal(planName('nope'), '');
  const shell = fs.readFileSync(path.join(repoRoot, "console/src/shell/AppShell.jsx"), 'utf8');
  assert.match(shell, /planName\(business\.plan\)/);
  assert.doesNotMatch(shell, /\{business\.plan\}/);
});
