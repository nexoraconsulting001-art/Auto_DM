import zlib from 'node:zlib';
import { discountPercent, formatRupees } from '../../contracts/catalog.js';
import { loadMadeWith } from './made-with.js';
import { buyerTheme } from './theme.js';

/**
 * The shared buyer layout (PRD 5.18), for every Phase 3 buyer page and later the store. See layout.js for the document and its
 * sections and theme.js for how a brand kit becomes its stylesheet.
 *
 *   const { theme, business, settings } = await loadBuyerLayout(repos, config);
 *   sendBuyerPage(res, buyerPage({ theme, business, meta, main }), { page: { kind: 'creator', ref: slug } });
 */
export * from './layout.js';
export { FALLBACK_COLORS, buyerTheme, themeCss, themeFontsHref } from './theme.js';
export { MADE_WITH_FEATURE, UTILITY_PAGES, loadMadeWith, madeWithBadge, madeWithFooter } from './made-with.js';

/**
 * The current business's theme, its name and logo for the header, its settings, and business.madeWith: the "Made with Bhava"
 * badge when the business carries it (badge.made_with, made-with.js), which buyerPage draws in the footer. `config` is the
 * server's (ctx.config), for the badge's sign-up address. Reads the database only.
 */
export async function loadBuyerLayout(repos, config) {
  const [settings, kit, madeWith] = await Promise.all([repos.settings.getAll(), repos.brandKit.get(), loadMadeWith(repos, config)]);
  const theme = buyerTheme(kit);
  return { theme, business: { name: settings.store_name, logoUrl: theme.logoUrl, madeWith }, settings, kit };
}

/** A card's price as text (K-03): "₹599", the MRP struck through and "-N%", or Sold out. Takes displayPrice()'s answer. */
export function priceText({ pricePaise, mrpPaise = null, soldOut = false } = {}) {
  if (pricePaise === null || pricePaise === undefined) return { now: '', was: '', off: '', soldOut };
  const off = discountPercent(pricePaise, mrpPaise);
  return { now: formatRupees(pricePaise), was: off ? formatRupees(mrpPaise) : '', off: off ? `-${off}%` : '', soldOut };
}

const PAGE_KINDS = new Set(['landing', 'category', 'product', 'store', 'link_in_bio', 'creator', 'checkout', 'other']);

/**
 * Sends a buyer page. `page` { kind, ref } is what the traffic counter records for it (src/modules/traffic reads res.locals.page),
 * needed where the address alone can't tell, such as the creator page at /<slug>. Buyer pages are never cached by a shared cache.
 * `sources` { script, frame, connect }: other sites' origins this page's own scripts need (a payment page's gateway). The
 * traffic module adds them to this page's Content-Security-Policy only (res.locals.contentSources); no other page gets them.
 */
export function sendBuyerPage(res, view, { status = 200, page = null, sources = null } = {}) {
  if (page && PAGE_KINDS.has(page.kind)) res.locals.page = { kind: page.kind, ref: String(page.ref ?? '').slice(0, 200) };
  if (sources) res.locals.contentSources = sources;
  // A page that already said how it may be kept (no-store for anything with a person's details) keeps its own rule.
  if (!res.get('Cache-Control')) res.set('Cache-Control', 'private, no-cache');
  // Every buyer page leaves compressed (8.12), from this one place.
  if (res.req) gzipOnEnd(res.req, res);
  return res.status(status).type('html').send(String(view));
}

/**
 * Compresses the page as it leaves (8.12), after the traffic module has added its script. Only a whole body handed to end()
 * is compressed, which is how res.send writes a page. Call it just before sendBuyerPage.
 */
export function gzipOnEnd(req, res) {
  if (res.locals.gzipOnEnd) return;
  if (!/\bgzip\b/i.test(req.get('accept-encoding') ?? '')) return;
  res.locals.gzipOnEnd = true;
  const end = res.end.bind(res);
  res.end = (chunk, encoding, done) => {
    res.end = end;
    const body = typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk;
    if (!Buffer.isBuffer(body) || body.length < 1024 || res.headersSent || res.getHeader('Content-Encoding')) return end(chunk, encoding, done);
    const packed = zlib.gzipSync(body, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', packed.length);
    res.vary('Accept-Encoding');
    res.removeHeader('ETag');
    return end(packed, typeof encoding === 'function' ? encoding : done);
  };
}
